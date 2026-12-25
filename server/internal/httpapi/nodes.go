package httpapi

import (
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm/clause"

	"kumo/internal/apierr"
	"kumo/internal/drive"
	"kumo/internal/model"
	"kumo/internal/textnorm"
)

const listLimit = 200 // for flat views; folders are returned whole

type nodeDTO struct {
	ID        string     `json:"id"`
	ParentID  string     `json:"parent_id"`
	Name      string     `json:"name"`
	IsDir     bool       `json:"is_dir"`
	Size      int64      `json:"size"`
	Mime      string     `json:"mime"`
	HasThumb  bool       `json:"has_thumb"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
	TrashedAt *time.Time `json:"trashed_at,omitempty"`
	Starred   bool       `json:"starred"`
	Shared    bool       `json:"shared"`
	Owner     *person    `json:"owner,omitempty"`
	Perm      string     `json:"perm"`
	CanRemove bool       `json:"can_remove"`
}

type person struct {
	ID          uint   `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
}

func baseDTO(n *model.Node) nodeDTO {
	return nodeDTO{
		ID: n.ID, ParentID: n.ParentID, Name: n.Name, IsDir: n.IsDir, Size: n.Size, Mime: n.Mime, HasThumb: drive.HasThumb(n.Mime),
		CreatedAt: n.CreatedAt, UpdatedAt: n.UpdatedAt, TrashedAt: n.TrashedAt, Perm: drive.Read.String(),
	}
}

// present converts nodes for one user, dropping any they cannot see.
func (a *API) present(u *model.User, nodes []*model.Node) ([]nodeDTO, error) {
	out := make([]nodeDTO, 0, len(nodes))
	if len(nodes) == 0 {
		return out, nil
	}
	access, err := a.drive.AccessTo(a.db, u, nodes...)
	if err != nil {
		return nil, err
	}
	starred, shared, owners := map[string]bool{}, map[string]bool{}, map[uint]*person{}
	for chunk := range slices.Chunk(nodes, listLimit) {
		ids, ownerIDs := make([]string, len(chunk)), []uint{}
		for i, n := range chunk {
			ids[i] = n.ID
			if _, ok := owners[n.OwnerID]; !ok {
				owners[n.OwnerID] = nil
				ownerIDs = append(ownerIDs, n.OwnerID)
			}
		}
		var hit []string
		if err := a.db.Model(&model.Star{}).Where("user_id = ? AND node_id IN ?", u.ID, ids).Pluck("node_id", &hit).Error; err != nil {
			return nil, err
		}
		for _, id := range hit {
			starred[id] = true
		}
		for _, m := range []any{&model.Share{}, &model.Link{}} {
			hit = nil
			if err := a.db.Model(m).Where("node_id IN ?", ids).Distinct().Pluck("node_id", &hit).Error; err != nil {
				return nil, err
			}
			for _, id := range hit {
				shared[id] = true
			}
		}
		if len(ownerIDs) > 0 {
			var us []model.User
			if err := a.db.Where("id IN ?", ownerIDs).Find(&us).Error; err != nil {
				return nil, err
			}
			for _, o := range us {
				owners[o.ID] = &person{o.ID, o.Username, o.DisplayName}
			}
		}
	}
	for _, n := range nodes {
		ac := access[n.ID]
		if ac.Perm == drive.None {
			continue
		}
		d := baseDTO(n)
		d.Starred, d.Shared, d.Owner = starred[n.ID], shared[n.ID], owners[n.OwnerID]
		d.Perm, d.CanRemove = ac.Perm.String(), ac.CanRemove()
		if ac.Perm != drive.Own && ac.Root == len(n.Ancestors())-1 {
			d.ParentID = "" // the containing folder is not theirs to know about
		}
		out = append(out, d)
	}
	return out, nil
}

func (a *API) list(c *gin.Context, u *model.User) (any, error) {
	var nodes []*model.Node
	live := a.db.Where("trashed_by = ''")
	resp := gin.H{}
	var err error
	switch view := c.Param("view"); view {
	case "folder":
		id := c.Query("id")
		if id == "" {
			err = live.Where("owner_id = ? AND parent_id = ''", u.ID).Find(&nodes).Error
			break
		}
		n, ac, e := a.drive.Get(a.db, u, id, drive.Read)
		if e != nil {
			return nil, e
		}
		if !n.IsDir {
			return nil, apierr.NotAFolder
		}
		if n.TrashedBy != "" {
			return nil, apierr.InTrash
		}
		if err = live.Where("parent_id = ?", id).Find(&nodes).Error; err != nil {
			return nil, err
		}
		chain := n.Ancestors()[max(ac.Root, 0):]
		var parents []*model.Node
		if err = a.db.Where("id IN ?", chain).Find(&parents).Error; err != nil {
			return nil, err
		}
		slices.SortFunc(parents, func(x, y *model.Node) int { return len(x.Path) - len(y.Path) })
		if resp["path"], err = a.present(u, parents); err != nil {
			return nil, err
		}
	case "shared":
		var ids []string
		if err = a.db.Model(&model.Share{}).Where("user_id = ?", u.ID).Order("created_at DESC").Pluck("node_id", &ids).Error; err == nil {
			nodes, err = a.byIDs(ids)
		}
	case "starred":
		var ids []string
		if err = a.db.Model(&model.Star{}).Where("user_id = ?", u.ID).Pluck("node_id", &ids).Error; err == nil {
			nodes, err = a.byIDs(ids)
		}
	case "recent":
		var ids []string
		if err = a.db.Model(&model.Recent{}).Where("user_id = ?", u.ID).Order("at DESC").Limit(listLimit).Pluck("node_id", &ids).Error; err == nil {
			nodes, err = a.byIDs(ids)
		}
	case "trash":
		err = a.db.Where("owner_id = ? AND trashed_by = id", u.ID).Order("trashed_at DESC").Find(&nodes).Error
	case "search":
		nodes, err = a.search(u, c.Query("q"), c.Query("type"))
	default:
		return nil, apierr.NotFound
	}
	if err != nil {
		return nil, err
	}
	resp["items"], err = a.present(u, nodes)
	return resp, err
}

// byIDs loads live nodes in the order given.
func (a *API) byIDs(ids []string) ([]*model.Node, error) {
	rank := make(map[string]int, len(ids))
	for i, id := range ids {
		rank[id] = i
	}
	var out []*model.Node
	for chunk := range slices.Chunk(ids, listLimit) {
		var part []*model.Node
		if err := a.db.Where("id IN ? AND trashed_by = ''", chunk).Find(&part).Error; err != nil {
			return nil, err
		}
		out = append(out, part...)
	}
	slices.SortFunc(out, func(x, y *model.Node) int { return rank[x.ID] - rank[y.ID] })
	return out, nil
}

var likeEscaper = strings.NewReplacer("!", "!!", "%", "!%", "_", "!_")

func (a *API) search(u *model.User, q, kind string) ([]*model.Node, error) {
	var nodes []*model.Node
	words := strings.Fields(textnorm.Fold(q))
	if len(words) == 0 && kind == "" {
		return nodes, nil
	}
	// Everything the user owns plus everything beneath what is shared with them.
	var roots []string
	if err := a.db.Model(&model.Node{}).Where("id IN (?)", a.db.Model(&model.Share{}).Select("node_id").Where("user_id = ?", u.ID)).
		Limit(listLimit).Pluck("path", &roots).Error; err != nil {
		return nil, err
	}
	scope := a.db.Where("owner_id = ?", u.ID)
	for _, p := range roots {
		scope = scope.Or("path LIKE ?", p+"%")
	}
	tx := a.db.Where("trashed_by = ''").Where(scope)
	for _, w := range words {
		tx = tx.Where("search LIKE ? ESCAPE '!'", "%"+likeEscaper.Replace(w)+"%")
	}
	switch kind {
	case "":
	case "folder":
		tx = tx.Where("is_dir = ?", true)
	case "image", "video", "audio":
		tx = tx.Where("mime LIKE ?", kind+"/%")
	case "document":
		tx = tx.Where(a.db.Where("mime LIKE ?", "text/%").Or("mime = ?", "application/pdf").Or("mime = ?", "application/msword").
			Or("mime LIKE ?", "application/vnd.ms-%").Or("mime LIKE ?", "application/vnd.openxml%"))
	case "archive":
		tx = tx.Where("mime IN ?", []string{"application/zip", "application/x-7z-compressed", "application/vnd.rar", "application/x-tar", "application/gzip", "application/x-xz"})
	default:
		return nil, apierr.BadRequest
	}
	err := tx.Order("updated_at DESC").Limit(listLimit).Find(&nodes).Error
	return nodes, err
}

func (a *API) one(u *model.User, n *model.Node) (any, error) {
	d, err := a.present(u, []*model.Node{n})
	if err != nil || len(d) == 0 {
		return nil, err
	}
	return d[0], nil
}

func (a *API) getNode(c *gin.Context, u *model.User) (any, error) {
	n, _, err := a.drive.Get(a.db, u, c.Param("id"), drive.Read)
	if err != nil {
		return nil, err
	}
	return a.one(u, n)
}

func (a *API) createFolder(c *gin.Context, u *model.User) (any, error) {
	var in struct {
		ParentID string `json:"parent_id"`
		Name     string `json:"name"`
		Reuse    bool   `json:"reuse"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	n, err := a.drive.CreateFolder(u, in.ParentID, in.Name, in.Reuse)
	if err != nil {
		return nil, err
	}
	return a.one(u, n)
}

func (a *API) renameNode(c *gin.Context, u *model.User) (any, error) {
	var in struct{ Name string }
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	return nil, a.drive.Rename(u, c.Param("id"), in.Name)
}

func (a *API) openNode(c *gin.Context, u *model.User) (any, error) {
	n, _, err := a.drive.Get(a.db, u, c.Param("id"), drive.Read)
	if err != nil {
		return nil, err
	}
	return nil, a.drive.Touch(u, n.ID)
}

func (a *API) batch(op string) handler {
	return func(c *gin.Context, u *model.User) (any, error) {
		var in struct {
			IDs      []string `json:"ids"`
			ParentID string   `json:"parent_id"`
			Starred  bool     `json:"starred"`
		}
		if err := bind(c, &in); err != nil || len(in.IDs) == 0 {
			return nil, apierr.BadRequest
		}
		switch op {
		case "move":
			return nil, a.drive.Move(u, in.IDs, in.ParentID)
		case "copy":
			return nil, a.drive.Copy(u, in.IDs, in.ParentID)
		case "trash":
			return nil, a.drive.Trash(u, in.IDs)
		case "restore":
			return nil, a.drive.Restore(u, in.IDs)
		case "purge":
			err := a.drive.Purge(u, in.IDs)
			if err == nil {
				a.audit(c, u, "purged", strconv.Itoa(len(in.IDs)))
			}
			return nil, err
		}
		if !in.Starred {
			return nil, a.db.Where("user_id = ? AND node_id IN ?", u.ID, in.IDs).Delete(&model.Star{}).Error
		}
		for _, id := range in.IDs {
			if _, _, err := a.drive.Get(a.db, u, id, drive.Read); err != nil {
				return nil, err
			}
			if err := a.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&model.Star{UserID: u.ID, NodeID: id}).Error; err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
}

func (a *API) emptyTrash(c *gin.Context, u *model.User) (any, error) {
	err := a.drive.EmptyTrash(u)
	if err == nil {
		a.audit(c, u, "trash_emptied", "")
	}
	return nil, err
}

// ---- file contents ----

// Types a browser may render from our origin. Everything else is downloaded:
// an uploaded HTML or SVG file must never run as a page of this site.
func inlineSafe(m string) bool {
	switch m {
	case "image/svg+xml":
		return false
	case "application/pdf":
		return true
	}
	return strings.HasPrefix(m, "image/") || strings.HasPrefix(m, "video/") || strings.HasPrefix(m, "audio/")
}

func (a *API) serve(c *gin.Context, n *model.Node) error {
	if n.IsDir {
		return apierr.BadRequest
	}
	f, err := a.drive.OpenBlob(n)
	if err != nil {
		return err
	}
	defer f.Close()
	h := c.Writer.Header()
	disp, ct := "inline", n.Mime
	if c.Query("download") != "" || !inlineSafe(n.Mime) {
		disp = "attachment"
	}
	if strings.HasPrefix(ct, "text/") || disp == "attachment" && !inlineSafe(ct) {
		ct = "application/octet-stream"
	}
	h.Set("Content-Type", ct)
	// Produces filename*=utf-8'' for non-ASCII names.
	h.Set("Content-Disposition", mime.FormatMediaType(disp, map[string]string{"filename": n.Name}))
	h.Set("Cache-Control", "private, no-cache")
	h.Set("ETag", `"`+n.BlobID+`"`)
	if ct != "application/pdf" { // Chrome's PDF viewer refuses to load sandboxed
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	}
	http.ServeContent(c.Writer, c.Request, "", n.UpdatedAt, f)
	return nil
}

func (a *API) serveThumb(c *gin.Context, n *model.Node) error {
	p, err := a.drive.Thumb(c.Request.Context(), n)
	if err != nil {
		return err
	}
	c.Header("Cache-Control", "private, max-age=86400")
	c.Header("Content-Type", "image/jpeg")
	http.ServeFile(c.Writer, c.Request, p)
	return nil
}

func (a *API) serveZip(c *gin.Context, name string, nodes []*model.Node) error {
	c.Header("Content-Type", "application/zip")
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name + ".zip"}))
	return a.drive.WriteZip(c.Writer, nodes)
}

func (a *API) content(c *gin.Context, u *model.User) (any, error) {
	n, _, err := a.drive.Get(a.db, u, c.Param("id"), drive.Read)
	if err != nil {
		return nil, err
	}
	return nil, a.serve(c, n)
}

func (a *API) thumb(c *gin.Context, u *model.User) (any, error) {
	n, _, err := a.drive.Get(a.db, u, c.Param("id"), drive.Read)
	if err != nil {
		return nil, err
	}
	return nil, a.serveThumb(c, n)
}

func (a *API) zip(c *gin.Context, u *model.User) (any, error) {
	var nodes []*model.Node
	for _, id := range strings.Split(c.Query("ids"), ",") {
		n, _, err := a.drive.Get(a.db, u, id, drive.Read)
		if err != nil {
			return nil, err
		}
		nodes = append(nodes, n)
	}
	name := nodes[0].Name
	if len(nodes) > 1 {
		name = "drive-" + time.Now().Format("20060102-150405")
	}
	return nil, a.serveZip(c, name, nodes)
}

// ---- uploads ----

func (a *API) uploadDTO(u *model.User, up *model.Upload, n *model.Node, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	out := gin.H{"id": up.ID, "received": up.Received, "size": up.Size}
	if n != nil {
		if out["node"], err = a.one(u, n); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (a *API) startUpload(c *gin.Context, u *model.User) (any, error) {
	var in struct {
		ParentID string `json:"parent_id"`
		Name     string `json:"name"`
		Size     int64  `json:"size"`
		Replace  bool   `json:"replace"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	up, n, err := a.drive.StartUpload(u, in.ParentID, in.Name, in.Size, in.Replace)
	return a.uploadDTO(u, up, n, err)
}

func (a *API) getUpload(c *gin.Context, u *model.User) (any, error) {
	up, err := a.drive.GetUpload(u, c.Param("id"))
	return a.uploadDTO(u, up, nil, err)
}

func (a *API) uploadChunk(c *gin.Context, u *model.User) (any, error) {
	off, err := strconv.ParseInt(c.Query("offset"), 10, 64)
	if err != nil || off < 0 {
		return nil, apierr.BadRequest
	}
	up, n, err := a.drive.WriteChunk(u, c.Param("id"), off, stallReader{c.Request.Body, http.NewResponseController(c.Writer)})
	return a.uploadDTO(u, up, n, err)
}

func (a *API) cancelUpload(c *gin.Context, u *model.User) (any, error) {
	return nil, a.drive.CancelUpload(u, c.Param("id"))
}
