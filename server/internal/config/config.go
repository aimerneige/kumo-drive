// Package config reads process-level configuration. Anything an administrator
// may change at runtime lives in model.Settings instead.
package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	Addr           string
	DataDir        string
	DBDriver       string // sqlite | mysql | postgres
	DBDSN          string
	TrustedProxies []string
	AdminUser      string
	AdminPassword  string
	MaxItems       int64 // files and folders per user, 0 = unlimited
}

func Load() (Config, error) {
	c := Config{
		Addr:          env("KUMO_ADDR", ":8090"),
		DataDir:       env("KUMO_DATA_DIR", "./data"),
		DBDriver:      strings.ToLower(env("KUMO_DB_DRIVER", "sqlite")),
		DBDSN:         os.Getenv("KUMO_DB_DSN"),
		AdminUser:     os.Getenv("KUMO_ADMIN_USERNAME"),
		AdminPassword: os.Getenv("KUMO_ADMIN_PASSWORD"),
	}
	for _, p := range strings.Split(os.Getenv("KUMO_TRUSTED_PROXIES"), ",") {
		if p = strings.TrimSpace(p); p != "" {
			c.TrustedProxies = append(c.TrustedProxies, p)
		}
	}
	n, err := strconv.ParseInt(env("KUMO_MAX_ITEMS_PER_USER", "200000"), 10, 64)
	if err != nil || n < 0 {
		return c, fmt.Errorf("KUMO_MAX_ITEMS_PER_USER: must be a number, 0 for no limit")
	}
	c.MaxItems = n
	switch c.DBDriver {
	case "sqlite":
		if c.DBDSN == "" {
			c.DBDSN = filepath.Join(c.DataDir, "kumo.db")
		}
	case "postgresql", "pgsql":
		c.DBDriver = "postgres"
	case "mysql", "postgres":
	default:
		return c, fmt.Errorf("KUMO_DB_DRIVER: unsupported driver %q (use sqlite, mysql or postgres)", c.DBDriver)
	}
	if c.DBDSN == "" {
		return c, fmt.Errorf("KUMO_DB_DSN is required for driver %s", c.DBDriver)
	}
	return c, nil
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
