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

func (s *Service) SetShare(u *model.User, nodeID string, userID uint, canWrite bool) error {
	n, _, err := s.Get(s.DB, u, nodeID, Write)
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
		DoUpdates: clause.AssignmentColumns([]string{"can_write"}),
	}).Create(&model.Share{NodeID: n.ID, UserID: userID, CanWrite: canWrite, CreatedBy: u.ID}).Error
}

// RemoveShare revokes access. Anyone may also drop a share made to themselves.
func (s *Service) RemoveShare(u *model.User, nodeID string, userID uint) error {
	if userID != u.ID {
		if _, _, err := s.Get(s.DB, u, nodeID, Write); err != nil {
			return err
		}
	}
	return s.DB.Where("node_id = ? AND user_id = ?", nodeID, userID).Delete(&model.Share{}).Error
}

func (s *Service) CreateLink(u *model.User, nodeID, password string, expires *time.Time) (*model.Link, error) {
	if !s.Settings.Get().AllowPublicLinks {
		return nil, apierr.LinksDisabled
	}
	n, _, err := s.Get(s.DB, u, nodeID, Write)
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

func (s *Service) DeleteLink(u *model.User, id string) error {
	var l model.Link
	if err := s.DB.First(&l, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return apierr.NotFound
		}
		return err
	}
	if _, _, err := s.Get(s.DB, u, l.NodeID, Write); err != nil {
		return err
	}
	return s.DB.Delete(&l).Error
}

// ResolveLink returns a usable link and its target. A link is only as good as
// its creator's current access: disabling them or revoking their share kills it.
func (s *Service) ResolveLink(token string) (*model.Link, *model.Node, error) {
	var l model.Link
	var u model.User
	if !s.Settings.Get().AllowPublicLinks ||
		s.DB.Take(&l, "token = ?", token).Error != nil ||
		(l.ExpiresAt != nil && l.ExpiresAt.Before(now())) ||
		s.DB.Take(&u, l.CreatedBy).Error != nil || u.Disabled {
		return nil, nil, apierr.LinkUnavailable
	}
	n, _, err := s.Get(s.DB, &u, l.NodeID, Write)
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
