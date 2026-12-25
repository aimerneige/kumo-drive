// Package model holds the GORM models. Column types and queries stick to what
// SQLite, MySQL 8 and PostgreSQL all support.
package model

import (
	"crypto/rand"
	"encoding/base32"
	"strings"
	"time"
)

type Role string

const (
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
	RoleViewer Role = "viewer"
)

func (r Role) Valid() bool { return r == RoleAdmin || r == RoleMember || r == RoleViewer }

// CanWrite reports whether the role may ever modify files. Viewers may not,
// whatever a share says.
func (r Role) CanWrite() bool { return r == RoleAdmin || r == RoleMember }

type User struct {
	ID           uint   `gorm:"primaryKey"`
	Username     string `gorm:"size:32;uniqueIndex;not null"`
	DisplayName  string `gorm:"size:64;not null"`
	PasswordHash string `gorm:"size:100;not null"`
	Role         Role   `gorm:"size:16;not null"`
	Locale       string `gorm:"size:35"` // BCP 47; empty = follow browser
	QuotaBytes   *int64 // nil = server default, 0 = unlimited
	UsedBytes    int64  `gorm:"not null;default:0"`
	Disabled     bool   `gorm:"not null;default:false"`
	LastLoginAt  *time.Time
	CreatedAt    time.Time
}

type Session struct {
	ID        string `gorm:"primaryKey;size:16"`
	TokenHash string `gorm:"size:64;uniqueIndex;not null"`
	UserID    uint   `gorm:"index;not null"`
	UserAgent string `gorm:"size:255"`
	IP        string `gorm:"size:64"`
	SeenAt    time.Time
	ExpiresAt time.Time `gorm:"index"`
	CreatedAt time.Time
}

// Node is a file or folder. Path is the materialised chain of IDs including
// the node itself ("/root/child/"), so ancestors and descendants each take a
// single portable query.
type Node struct {
	ID       string `gorm:"primaryKey;size:16"`
	OwnerID  uint   `gorm:"index;not null"`
	ParentID string `gorm:"size:16;index;not null"` // "" = top level
	Path     string `gorm:"size:750;index;not null"`
	Name     string `gorm:"size:255;not null"`
	Search   string `gorm:"type:text"`
	// LiveKey is unique per (folder, name) and NULL once trashed, which gives
	// database-enforced unique names without partial indexes.
	LiveKey   *string `gorm:"size:64;uniqueIndex"`
	IsDir     bool    `gorm:"not null"`
	Size      int64   `gorm:"not null;default:0"`
	Mime      string  `gorm:"size:127"`
	BlobID    string  `gorm:"size:32;index"`
	CreatedBy uint
	CreatedAt time.Time
	UpdatedAt time.Time  `gorm:"index"`
	TrashedBy string     `gorm:"size:16;index;not null;default:''"` // ID of the node whose deletion took this one along
	TrashedAt *time.Time `gorm:"index"`
}

// Ancestors returns the IDs on the path, outermost first, including n.
func (n *Node) Ancestors() []string {
	return strings.Split(strings.Trim(n.Path, "/"), "/")
}

type Share struct {
	NodeID    string `gorm:"primaryKey;size:16"`
	UserID    uint   `gorm:"primaryKey;autoIncrement:false;index"`
	CanWrite  bool   `gorm:"not null"`
	CreatedBy uint
	CreatedAt time.Time
}

type Link struct {
	ID           string `gorm:"primaryKey;size:16"`
	Token        string `gorm:"size:32;uniqueIndex;not null"`
	NodeID       string `gorm:"size:16;index;not null"`
	PasswordHash string `gorm:"size:100"`
	ExpiresAt    *time.Time
	Visits       int64 `gorm:"not null;default:0"`
	CreatedBy    uint  `gorm:"index"`
	CreatedAt    time.Time
}

type Star struct {
	UserID uint   `gorm:"primaryKey;autoIncrement:false"`
	NodeID string `gorm:"primaryKey;size:16;index"`
}

type Recent struct {
	UserID uint      `gorm:"primaryKey;autoIncrement:false"`
	NodeID string    `gorm:"primaryKey;size:16;index"`
	At     time.Time `gorm:"index"`
}

type Upload struct {
	ID        string `gorm:"primaryKey;size:16"`
	UserID    uint   `gorm:"index;not null"`
	OwnerID   uint   `gorm:"index;not null"`
	ParentID  string `gorm:"size:16;not null"`
	Name      string `gorm:"size:255;not null"`
	Size      int64  `gorm:"not null"`
	Received  int64  `gorm:"not null;default:0"`
	Replace   bool   `gorm:"not null"`
	CreatedAt time.Time
	UpdatedAt time.Time `gorm:"index"`
}

// Audit stores an action code and parameters, never prose, so the log reads in
// whichever language the administrator uses.
type Audit struct {
	ID        uint   `gorm:"primaryKey"`
	ActorName string `gorm:"size:64"`
	Action    string `gorm:"size:40;index"`
	Target    string `gorm:"size:255"`
	IP        string `gorm:"size:64"`
	CreatedAt time.Time
}

type settingRow struct {
	Name  string `gorm:"primaryKey;size:32"`
	Value string `gorm:"type:text"`
}

func (settingRow) TableName() string { return "settings" }

var idEnc = base32.NewEncoding("abcdefghijkmnpqrstuvwxyz23456789").WithPadding(base32.NoPadding)

// NewID returns 80 random bits in lowercase base32. Lowercase matters: MySQL's
// default collation compares case-insensitively.
func NewID() string { return RandomToken(10) }

func RandomToken(bytes int) string {
	b := make([]byte, bytes)
	rand.Read(b)
	return idEnc.EncodeToString(b)
}
