package model

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sync/atomic"
	"time"

	"github.com/glebarez/sqlite"
	sqlmysql "github.com/go-sql-driver/mysql"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"

	"kumo/internal/apierr"
)

func Open(driver, dsn string) (*gorm.DB, error) {
	var d gorm.Dialector
	switch driver {
	case "sqlite":
		if err := os.MkdirAll(filepath.Dir(dsn), 0o700); err != nil {
			return nil, err
		}
		d = sqlite.Open(dsn + "?_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_txlock=immediate")
	case "mysql":
		c, err := sqlmysql.ParseDSN(dsn)
		if err != nil {
			return nil, fmt.Errorf("mysql dsn: %w", err)
		}
		c.ParseTime, c.Loc = true, time.UTC
		if c.Params == nil {
			c.Params = map[string]string{}
		}
		if c.Params["charset"] == "" {
			c.Params["charset"] = "utf8mb4" // file names need full Unicode
		}
		d = mysql.Open(c.FormatDSN())
	case "postgres":
		d = postgres.Open(dsn)
	default:
		return nil, fmt.Errorf("unsupported driver %q", driver)
	}
	db, err := gorm.Open(d, &gorm.Config{
		TranslateError: true,
		NowFunc:        func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) },
		Logger: logger.New(log.Default(), logger.Config{
			SlowThreshold: time.Second, LogLevel: logger.Warn, IgnoreRecordNotFoundError: true, ParameterizedQueries: true,
		}),
	})
	if err != nil {
		return nil, err
	}
	if driver == "mysql" {
		db = db.Set("gorm:table_options", "CHARSET=utf8mb4")
	}
	if err := db.AutoMigrate(&User{}, &Session{}, &Node{}, &Share{}, &Link{}, &Star{}, &Recent{}, &Upload{}, &Audit{}, &settingRow{}); err != nil {
		return nil, fmt.Errorf("migrate: %w", err)
	}
	return db.Session(&gorm.Session{NewDB: true}), nil
}

// Localized is administrator-written text per locale tag. The client picks the
// reader's language and falls back along the same chain as the UI messages.
type Localized map[string]string

type Settings struct {
	SiteName           Localized `json:"site_name"`
	Announcement       Localized `json:"announcement"`
	DefaultLocale      string    `json:"default_locale"`
	SeedColor          string    `json:"seed_color"`
	AllowRegistration  bool      `json:"allow_registration"`
	RegistrationRole   Role      `json:"registration_role"`
	AllowPublicLinks   bool      `json:"allow_public_links"`
	DefaultQuota       int64     `json:"default_quota"`   // bytes, 0 = unlimited
	MaxUploadSize      int64     `json:"max_upload_size"` // bytes, 0 = unlimited
	TrashRetentionDays int       `json:"trash_retention_days"`
	SessionDays        int       `json:"session_days"`
}

func DefaultSettings() Settings {
	return Settings{
		SiteName: Localized{"en": "Kumo Drive", "zh-CN": "云盘 Kumo", "ja": "くもドライブ"}, Announcement: Localized{},
		DefaultLocale: "en", SeedColor: "#3F6BD8", RegistrationRole: RoleViewer, AllowPublicLinks: true,
		DefaultQuota: 10 << 30, TrashRetentionDays: 30, SessionDays: 30,
	}
}

var (
	colorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	// The server deliberately does not know which languages exist: any
	// well-formed tag is accepted, so adding one is a client-only change.
	localeRe = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)
)

func ValidLocale(s string) bool { return len(s) <= 35 && localeRe.MatchString(s) }

func (s *Settings) Validate() error {
	bad := func(field string) error { return apierr.SettingInvalid.With(apierr.Params{"field": field}) }
	for field, l := range map[string]Localized{"site_name": s.SiteName, "announcement": s.Announcement} {
		for tag, v := range l {
			if !ValidLocale(tag) || len(v) > 2000 {
				return bad(field)
			}
			if v == "" {
				delete(l, tag)
			}
		}
	}
	switch {
	case !ValidLocale(s.DefaultLocale):
		return bad("default_locale")
	case !colorRe.MatchString(s.SeedColor):
		return bad("seed_color")
	case s.RegistrationRole != RoleMember && s.RegistrationRole != RoleViewer:
		return bad("registration_role")
	case s.DefaultQuota < 0:
		return bad("default_quota")
	case s.MaxUploadSize < 0:
		return bad("max_upload_size")
	case s.TrashRetentionDays < 0 || s.TrashRetentionDays > 3650:
		return bad("trash_retention_days")
	case s.SessionDays < 1 || s.SessionDays > 365:
		return bad("session_days")
	}
	return nil
}

// SettingsStore caches the settings row in memory.
type SettingsStore struct {
	db  *gorm.DB
	cur atomic.Pointer[Settings]
}

func NewSettingsStore(db *gorm.DB) (*SettingsStore, error) {
	st := &SettingsStore{db: db}
	s := DefaultSettings()
	var row settingRow
	err := db.First(&row, "name = ?", "server").Error
	if err == nil {
		err = json.Unmarshal([]byte(row.Value), &s)
	} else if errors.Is(err, gorm.ErrRecordNotFound) {
		err = nil
	}
	st.cur.Store(&s)
	return st, err
}

func (st *SettingsStore) Get() Settings { return *st.cur.Load() }

func (st *SettingsStore) Save(s Settings) error {
	if err := s.Validate(); err != nil {
		return err
	}
	b, _ := json.Marshal(s)
	if err := st.db.Clauses(clause.OnConflict{UpdateAll: true}).Create(&settingRow{"server", string(b)}).Error; err != nil {
		return err
	}
	st.cur.Store(&s)
	return nil
}
