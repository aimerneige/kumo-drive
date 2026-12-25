package drive

import (
	"errors"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"kumo/internal/apierr"
	"kumo/internal/model"
)

// Only the owner decides who has access. Editors who could pass it on would be
// able to keep it after their own share is revoked.

func (s *Service) SetShare(u *model.User, nodeID string, userID uint, canWrite bool) error {
	n, _, err := s.Get(s.DB, u, nodeID, Own)
	if err != nil {
		return err
	}
	if n.OwnerID == userID {
		return apierr.ShareWithOwner
	}
	var c int64
	if err := s.DB.Model(&model.User{}).Where("id = ?", userID).Count(&c).Error; err != nil {
		return err
	}
	if c == 0 {
		return apierr.NotFound
	}
	return s.DB.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "node_id"}, {Name: "user_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"can_write", "created_by"}),
	}).Create(&model.Share{NodeID: n.ID, UserID: userID, CanWrite: canWrite, CreatedBy: u.ID}).Error
}

// RemoveShare revokes access to a node and everything below it, including what
// that user passed on themselves. Anyone may also drop shares made to them.
func (s *Service) RemoveShare(u *model.User, nodeID string, userID uint) error {
	if userID == u.ID {
		return s.DB.Where("node_id = ? AND user_id = ?", nodeID, userID).Delete(&model.Share{}).Error
	}
	n, _, err := s.Get(s.DB, u, nodeID, Own)
	if err != nil {
		return err
	}
	return s.DB.Transaction(func(tx *gorm.DB) error {
		below := func() *gorm.DB { return tx.Model(&model.Node{}).Select("id").Where("path LIKE ?", n.Path+"%") }
		if err := tx.Where("node_id IN (?) AND (user_id = ? OR created_by = ?)", below(), userID, userID).Delete(&model.Share{}).Error; err != nil {
			return err
		}
		return tx.Where("node_id IN (?) AND created_by = ?", below(), userID).Delete(&model.Link{}).Error
	})
}

type (
	ShareBelow struct {
		NodeID   string
		NodeName string
		UserID   uint
	}
	LinkBelow struct {
		ID       string
		NodeID   string
		NodeName string
	}
)

// SharedBelow lists shares and links set on live descendants of n.
func (s *Service) SharedBelow(n *model.Node) (shares []ShareBelow, links []LinkBelow, err error) {
	if !n.IsDir {
		return nil, nil, nil
	}
	find := func(table, cols string, out any) error {
		return s.DB.Table(table+" AS t").Joins("JOIN nodes ON nodes.id = t.node_id").
			Where("nodes.path LIKE ? AND nodes.id <> ? AND nodes.trashed_by = ''", n.Path+"%", n.ID).
			Select(cols + ", t.node_id AS node_id, nodes.name AS node_name").Order("nodes.path").Limit(batchSize).Scan(out).Error
	}
	if err = find("shares", "t.user_id AS user_id", &shares); err == nil {
		err = find("links", "t.id AS id", &links)
	}
	return
}

func (s *Service) CreateLink(u *model.User, nodeID, password string, expires *time.Time) (*model.Link, error) {
	if !s.Settings.Get().AllowPublicLinks {
		return nil, apierr.LinksDisabled
	}
	n, _, err := s.Get(s.DB, u, nodeID, Own)
	if err != nil {
		return nil, err
	}
	l := &model.Link{ID: model.NewID(), Token: model.RandomToken(20), NodeID: n.ID, ExpiresAt: expires, CreatedBy: u.ID}
	if password != "" {
		if len(password) > 72 {
			return nil, apierr.PasswordTooLong
		}
		h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return nil, err
		}
		l.PasswordHash = string(h)
	}
	return l, s.DB.Create(l).Error
}

func (s *Service) DeleteLink(u *model.User, id string) (*model.Node, error) {
	var l model.Link
	if err := s.DB.First(&l, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			err = apierr.NotFound
		}
		return nil, err
	}
	n, _, err := s.Get(s.DB, u, l.NodeID, Own)
	if err != nil {
		return nil, err
	}
	return n, s.DB.Delete(&l).Error
}

// ResolveLink returns a usable link and its target. A link only works
// while its creator is active and owns the target.
func (s *Service) ResolveLink(token string) (*model.Link, *model.Node, error) {
	var l model.Link
	var u model.User
	if !s.Settings.Get().AllowPublicLinks ||
		s.DB.Take(&l, "token = ?", token).Error != nil ||
		(l.ExpiresAt != nil && l.ExpiresAt.Before(now())) ||
		s.DB.Take(&u, l.CreatedBy).Error != nil || u.Disabled {
		return nil, nil, apierr.LinkUnavailable
	}
	n, _, err := s.Get(s.DB, &u, l.NodeID, Own)
	if err != nil {
		return nil, nil, apierr.LinkUnavailable
	}
	return &l, n, nil
}

// LinkNode loads a node reachable through a link to root.
func (s *Service) LinkNode(root *model.Node, id string) (*model.Node, error) {
	if id == "" || id == root.ID {
		return root, nil
	}
	var n model.Node
	if err := s.DB.Take(&n, "id = ? AND "+liveOnly, id).Error; err != nil || !strings.HasPrefix(n.Path, root.Path) {
		return nil, apierr.NotFound
	}
	return &n, nil
}
