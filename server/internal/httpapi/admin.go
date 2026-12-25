package httpapi

import (
	"errors"
	"runtime"
	"strconv"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"kumo/internal/apierr"
	"kumo/internal/drive"
	"kumo/internal/model"
)

func (a *API) adminUserDTO(u *model.User) gin.H {
	return gin.H{
		"id": u.ID, "username": u.Username, "display_name": u.DisplayName, "role": u.Role, "disabled": u.Disabled,
		"used": u.UsedBytes, "quota_bytes": u.QuotaBytes, "quota": a.drive.QuotaOf(u), "last_login_at": u.LastLoginAt, "created_at": u.CreatedAt,
	}
}

func (a *API) adminUsers(*gin.Context, *model.User) (any, error) {
	var us []model.User
	err := a.db.Order("id").Find(&us).Error
	out := make([]gin.H, 0, len(us))
	for i := range us {
		out = append(out, a.adminUserDTO(&us[i]))
	}
	return out, err
}

type userInput struct {
	Username    string     `json:"username"`
	DisplayName string     `json:"display_name"`
	Password    string     `json:"password"`
	Role        model.Role `json:"role"`
	QuotaBytes  *int64     `json:"quota_bytes"`
	Disabled    bool       `json:"disabled"`
}

func (in *userInput) valid() bool {
	return in.Role.Valid() && (in.QuotaBytes == nil || *in.QuotaBytes >= 0)
}

func (a *API) adminCreateUser(c *gin.Context, me *model.User) (any, error) {
	var in userInput
	if err := bind(c, &in); err != nil || !in.valid() {
		return nil, apierr.BadRequest
	}
	u := &model.User{Username: in.Username, DisplayName: in.DisplayName, Role: in.Role, QuotaBytes: in.QuotaBytes}
	if err := NewUser(a.db, u, in.Password); err != nil {
		return nil, err
	}
	a.audit(c, me, "user_created", u.Username)
	return a.adminUserDTO(u), nil
}

func (a *API) loadUser(c *gin.Context) (*model.User, error) {
	id, err := userParam(c, "id")
	if err != nil {
		return nil, err
	}
	var u model.User
	err = a.db.Take(&u, id).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = apierr.NotFound
	}
	return &u, err
}

// adminUpdateUser replaces the editable fields. Password is optional.
func (a *API) adminUpdateUser(c *gin.Context, me *model.User) (any, error) {
	u, err := a.loadUser(c)
	if err != nil {
		return nil, err
	}
	var in userInput
	if err := bind(c, &in); err != nil || !in.valid() {
		return nil, apierr.BadRequest
	}
	// Admins cannot demote or lock themselves out, so one always remains.
	if u.ID == me.ID && (in.Role != model.RoleAdmin || in.Disabled) {
		return nil, apierr.CannotEditSelf
	}
	// Own password: only via /me/password, which asks for the current one, so a
	// borrowed session cannot be turned into a permanent takeover.
	if u.ID == me.ID && in.Password != "" {
		return nil, apierr.PasswordViaSettings
	}
	u.DisplayName, u.Role, u.QuotaBytes, u.Disabled = cleanDisplay(in.DisplayName, u.Username), in.Role, in.QuotaBytes, in.Disabled
	if in.Password != "" {
		if u.PasswordHash, err = HashPassword(in.Password); err != nil {
			return nil, err
		}
	}
	if err := a.db.Model(u).Select("display_name", "role", "quota_bytes", "disabled", "password_hash").Updates(u).Error; err != nil {
		return nil, err
	}
	if in.Disabled || in.Password != "" {
		if err := a.db.Delete(&model.Session{}, "user_id = ? AND id <> ?", u.ID, c.GetString("session")).Error; err != nil {
			return nil, err
		}
	}
	a.audit(c, me, "user_updated", u.Username)
	return a.adminUserDTO(u), nil
}

func (a *API) adminDeleteUser(c *gin.Context, me *model.User) (any, error) {
	u, err := a.loadUser(c)
	if err != nil {
		return nil, err
	}
	if u.ID == me.ID {
		return nil, apierr.CannotEditSelf
	}
	var heir *model.User
	switch c.Query("files") {
	case "transfer":
		heir = me
	case "delete":
	default:
		return nil, apierr.BadRequest // never guess about deleting someone's files
	}
	if err := a.drive.DeleteUser(u.ID, heir); err != nil {
		return nil, err
	}
	a.audit(c, me, "user_deleted", u.Username)
	return nil, nil
}

func (a *API) adminSettings(*gin.Context, *model.User) (any, error) { return a.settings.Get(), nil }

func (a *API) adminSaveSettings(c *gin.Context, me *model.User) (any, error) {
	var s model.Settings
	if err := bind(c, &s); err != nil {
		return nil, err
	}
	if err := a.settings.Save(s); err != nil {
		return nil, err
	}
	a.audit(c, me, "settings_updated", "")
	return a.settings.Get(), nil
}

func (a *API) adminStats(*gin.Context, *model.User) (any, error) {
	var users, files, folders int64
	var used int64
	err := errors.Join(
		a.db.Model(&model.User{}).Count(&users).Error,
		a.db.Model(&model.Node{}).Where("is_dir = ?", false).Count(&files).Error,
		a.db.Model(&model.Node{}).Where("is_dir = ?", true).Count(&folders).Error,
		a.db.Model(&model.User{}).Select("COALESCE(SUM(used_bytes), 0)").Scan(&used).Error,
	)
	free, total := drive.DiskSpace(a.drive.Dir())
	return gin.H{"users": users, "files": files, "folders": folders, "used": used, "disk_free": free, "disk_total": total,
		"db_driver": a.dbDriver, "go_version": runtime.Version()}, err
}

func (a *API) adminAudit(c *gin.Context, _ *model.User) (any, error) {
	const page = 50
	tx := a.db.Order("id DESC").Limit(page)
	if before, err := strconv.ParseUint(c.Query("before"), 10, 63); err == nil {
		tx = tx.Where("id < ?", before)
	}
	var es []model.Audit
	err := tx.Find(&es).Error
	out := make([]gin.H, 0, len(es))
	for _, e := range es {
		out = append(out, gin.H{"id": e.ID, "actor": e.ActorName, "action": e.Action, "target": e.Target, "ip": e.IP, "at": e.CreatedAt})
	}
	return gin.H{"items": out, "more": len(es) == page}, err
}
