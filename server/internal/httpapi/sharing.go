package httpapi

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"

	"kumo/internal/apierr"
	"kumo/internal/drive"
	"kumo/internal/model"
)

// people finds accounts to share with.
func (a *API) people(c *gin.Context, u *model.User) (any, error) {
	out := []gin.H{}
	if !u.Role.CanWrite() {
		return nil, apierr.Forbidden
	}
	q := likeEscaper.Replace(c.Query("q"))
	var us []model.User
	err := a.db.Where("disabled = ? AND id <> ?", false, u.ID).
		Where("username LIKE ? ESCAPE '!' OR display_name LIKE ? ESCAPE '!'", "%"+q+"%", "%"+q+"%").
		Order("username").Limit(20).Find(&us).Error
	for _, p := range us {
		out = append(out, gin.H{"id": p.ID, "username": p.Username, "display_name": p.DisplayName, "role": p.Role})
	}
	return out, err
}

func linkDTO(l *model.Link) gin.H {
	return gin.H{"id": l.ID, "token": l.Token, "has_password": l.PasswordHash != "", "expires_at": l.ExpiresAt, "visits": l.Visits, "created_at": l.CreatedAt}
}

func (a *API) sharing(c *gin.Context, u *model.User) (any, error) {
	n, _, err := a.drive.Get(a.db, u, c.Param("id"), drive.Own)
	if err != nil {
		return nil, err
	}
	var shares []model.Share
	if err := a.db.Where("node_id IN ?", n.Ancestors()).Order("created_at").Find(&shares).Error; err != nil {
		return nil, err
	}
	inner, innerLinks, err := a.drive.SharedBelow(n)
	if err != nil {
		return nil, err
	}
	ids := []uint{n.OwnerID}
	for _, s := range inner {
		ids = append(ids, s.UserID)
	}
	for _, s := range shares {
		ids = append(ids, s.UserID)
	}
	var us []model.User
	if err := a.db.Where("id IN ?", ids).Find(&us).Error; err != nil {
		return nil, err
	}
	who := map[uint]model.User{}
	for _, x := range us {
		who[x.ID] = x
	}
	o := who[n.OwnerID]
	list := []gin.H{}
	for _, s := range shares {
		p, ok := who[s.UserID]
		if !ok {
			continue
		}
		list = append(list, gin.H{
			"user":      person{p.ID, p.Username, p.DisplayName},
			"role":      p.Role,
			"can_write": s.CanWrite && p.Role.CanWrite(),
			"inherited": s.NodeID != n.ID,
		})
	}
	var ls []model.Link
	if err := a.db.Where("node_id = ?", n.ID).Order("created_at").Find(&ls).Error; err != nil {
		return nil, err
	}
	links := []gin.H{}
	for i := range ls {
		links = append(links, linkDTO(&ls[i]))
	}
	// Shares and links set on something further down, which would otherwise go
	// unnoticed when access to this folder is reviewed.
	below := []gin.H{}
	for _, s := range inner {
		if p, ok := who[s.UserID]; ok {
			below = append(below, gin.H{"node_id": s.NodeID, "node_name": s.NodeName, "user": person{p.ID, p.Username, p.DisplayName}})
		}
	}
	for _, l := range innerLinks {
		below = append(below, gin.H{"node_id": l.NodeID, "node_name": l.NodeName, "link_id": l.ID})
	}
	return gin.H{"owner": person{o.ID, o.Username, o.DisplayName}, "shares": list, "links": links, "below": below}, nil
}

func userParam(c *gin.Context, key string) (uint, error) {
	id, err := strconv.ParseUint(c.Param(key), 10, 32)
	if err != nil {
		return 0, apierr.BadRequest
	}
	return uint(id), nil
}

func (a *API) setShare(c *gin.Context, u *model.User) (any, error) {
	id, err := userParam(c, "user")
	if err != nil {
		return nil, err
	}
	var in struct {
		CanWrite bool `json:"can_write"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	if err := a.drive.SetShare(u, c.Param("id"), id, in.CanWrite); err != nil {
		return nil, err
	}
	a.audit(c, u, "share_set", a.username(id))
	return nil, nil
}

func (a *API) removeShare(c *gin.Context, u *model.User) (any, error) {
	id, err := userParam(c, "user")
	if err != nil {
		return nil, err
	}
	if err := a.drive.RemoveShare(u, c.Param("id"), id); err != nil {
		return nil, err
	}
	a.audit(c, u, "share_removed", a.username(id))
	return nil, nil
}

func (a *API) username(id uint) string {
	var u model.User
	a.db.Take(&u, id)
	return u.Username
}

func (a *API) createLink(c *gin.Context, u *model.User) (any, error) {
	var in struct {
		Password  string     `json:"password"`
		ExpiresAt *time.Time `json:"expires_at"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	if in.ExpiresAt != nil {
		t := in.ExpiresAt.UTC()
		in.ExpiresAt = &t
	}
	l, err := a.drive.CreateLink(u, c.Param("id"), in.Password, in.ExpiresAt)
	if err != nil {
		return nil, err
	}
	if n, _, err := a.drive.Get(a.db, u, l.NodeID, drive.Read); err == nil {
		a.audit(c, u, "link_created", n.Name)
	}
	return linkDTO(l), nil
}

func (a *API) deleteLink(c *gin.Context, u *model.User) (any, error) {
	n, err := a.drive.DeleteLink(u, c.Param("id"))
	if err != nil {
		return nil, err
	}
	a.audit(c, u, "link_deleted", n.Name)
	return nil, nil
}

// ---- visitors ----

// linkProof is stored in a cookie once the password has been given. It covers
// the hash, so changing the password invalidates it.
func (a *API) linkProof(l *model.Link) string {
	m := hmac.New(sha256.New, a.linkKey)
	m.Write([]byte(l.Token + "\x00" + l.PasswordHash))
	return hex.EncodeToString(m.Sum(nil))
}

func (a *API) openLink(c *gin.Context) (*model.Link, *model.Node, error) {
	l, n, err := a.drive.ResolveLink(c.Param("token"))
	if err != nil {
		return nil, nil, err
	}
	if l.PasswordHash != "" {
		got, _ := c.Cookie("kumo_link")
		if !hmac.Equal([]byte(got), []byte(a.linkProof(l))) {
			return nil, nil, apierr.LinkPassword
		}
	}
	return l, n, nil
}

func (a *API) linkedNode(c *gin.Context, id string) (*model.Node, error) {
	_, root, err := a.openLink(c)
	if err != nil {
		return nil, err
	}
	return a.drive.LinkNode(root, id)
}

func publicDTO(root, n *model.Node) nodeDTO {
	d := baseDTO(n)
	if n.ID == root.ID {
		d.ParentID = ""
	}
	return d
}

func (a *API) publicInfo(c *gin.Context, _ *model.User) (any, error) {
	l, n, err := a.openLink(c)
	if err != nil {
		return nil, err
	}
	a.db.Model(l).UpdateColumn("visits", gorm.Expr("visits + 1"))
	var o model.User
	a.db.Take(&o, n.OwnerID)
	return gin.H{"node": publicDTO(n, n), "owner_name": o.DisplayName}, nil
}

func (a *API) publicUnlock(c *gin.Context, _ *model.User) (any, error) {
	var in struct{ Password string }
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	l, _, err := a.drive.ResolveLink(c.Param("token"))
	if err != nil {
		return nil, err
	}
	if l.PasswordHash != "" {
		key := "link|" + clientNet(c) + "|" + l.ID
		if err := a.logins.take(key, maxFailures); err != nil {
			return nil, err
		}
		if bcrypt.CompareHashAndPassword([]byte(l.PasswordHash), []byte(in.Password)) != nil {
			return nil, apierr.LinkPasswordWrong
		}
		a.logins.reset(key)
	}
	setCookie(c, "kumo_link", a.linkProof(l), "/api/public/"+l.Token, 86400)
	return nil, nil
}

func (a *API) publicList(c *gin.Context, _ *model.User) (any, error) {
	_, root, err := a.openLink(c)
	if err != nil {
		return nil, err
	}
	dir, err := a.drive.LinkNode(root, c.Query("id"))
	if err != nil {
		return nil, err
	}
	if !dir.IsDir {
		return nil, apierr.NotAFolder
	}
	var kids, parents []*model.Node
	if err := a.db.Where("parent_id = ? AND trashed_by = ''", dir.ID).Find(&kids).Error; err != nil {
		return nil, err
	}
	chain := dir.Ancestors()
	if err := a.db.Where("id IN ?", chain[slices.Index(chain, root.ID):]).Find(&parents).Error; err != nil {
		return nil, err
	}
	slices.SortFunc(parents, func(x, y *model.Node) int { return len(x.Path) - len(y.Path) })
	items, path := []nodeDTO{}, []nodeDTO{}
	for _, n := range kids {
		items = append(items, publicDTO(root, n))
	}
	for _, n := range parents {
		path = append(path, publicDTO(root, n))
	}
	return gin.H{"items": items, "path": path}, nil
}

func (a *API) publicZip(c *gin.Context, _ *model.User) (any, error) {
	n, err := a.linkedNode(c, c.Query("id"))
	if err != nil {
		return nil, err
	}
	return nil, a.serveZip(c, n.Name, []*model.Node{n})
}

func (a *API) publicContent(c *gin.Context, _ *model.User) (any, error) {
	n, err := a.linkedNode(c, c.Param("id"))
	if err != nil {
		return nil, err
	}
	return nil, a.serve(c, n)
}

func (a *API) publicThumb(c *gin.Context, _ *model.User) (any, error) {
	n, err := a.linkedNode(c, c.Param("id"))
	if err != nil {
		return nil, err
	}
	return nil, a.serveThumb(c, n)
}
