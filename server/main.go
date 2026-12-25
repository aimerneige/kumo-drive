// Kumo Drive: a self-hosted, multi-user file drive.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"kumo/internal/config"
	"kumo/internal/drive"
	"kumo/internal/httpapi"
	"kumo/internal/model"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

func run(args []string) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return err
	}
	db, err := model.Open(cfg.DBDriver, cfg.DBDSN)
	if err != nil {
		return err
	}
	if len(args) > 0 {
		if args[0] == "reset-password" && len(args) == 2 {
			return resetPassword(db, args[1])
		}
		return fmt.Errorf("usage: kumo [reset-password <username>]")
	}

	settings, err := model.NewSettingsStore(db)
	if err != nil {
		return err
	}
	svc, err := drive.New(db, settings, cfg.DataDir)
	if err != nil {
		return err
	}
	svc.MaxNodes = cfg.MaxItems
	key, err := secretKey(filepath.Join(cfg.DataDir, "secret.key"))
	if err != nil {
		return err
	}
	code, err := firstRun(db, cfg)
	if err != nil {
		return err
	}
	gin.SetMode(gin.ReleaseMode)
	h, err := httpapi.New(db, svc, settings, httpapi.Options{
		DBDriver: cfg.DBDriver, SetupCode: code, LinkKey: key, TrustedProxies: cfg.TrustedProxies,
	})
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		for {
			if err := svc.Janitor(); err != nil {
				log.Printf("janitor: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Hour):
			}
		}
	}()

	// No ReadTimeout or WriteTimeout: large transfers may take hours.
	srv := &http.Server{Addr: cfg.Addr, Handler: h, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		srv.Shutdown(c)
	}()
	log.Printf("listening on %s (database: %s)", cfg.Addr, cfg.DBDriver)
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// firstRun creates the administrator from the environment, or returns a code
// that must be typed into the setup page, so a stranger who finds the server
// first cannot claim it.
func firstRun(db *gorm.DB, cfg config.Config) (string, error) {
	var n int64
	if err := db.Model(&model.User{}).Count(&n).Error; err != nil || n > 0 {
		return model.NewID(), err
	}
	if cfg.AdminUser != "" {
		u := &model.User{Username: cfg.AdminUser, Role: model.RoleAdmin}
		if err := httpapi.NewUser(db, u, cfg.AdminPassword); err != nil {
			return "", fmt.Errorf("create administrator from environment: %w", err)
		}
		log.Printf("created administrator %q", u.Username)
		return model.NewID(), nil
	}
	code := model.RandomToken(5)
	log.Printf("first run: open the web page and enter setup code  %s", code)
	return code, nil
}

func secretKey(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err == nil && len(b) >= 32 {
		return b, nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	b = []byte(model.RandomToken(40))
	return b, os.WriteFile(path, b, 0o600)
}

func resetPassword(db *gorm.DB, name string) error {
	var u model.User
	if err := db.Take(&u, "username = ?", strings.ToLower(name)).Error; err != nil {
		return fmt.Errorf("user %q: %w", name, err)
	}
	fmt.Print("New password: ")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && line == "" {
		return err
	}
	h, err := httpapi.HashPassword(strings.TrimRight(line, "\r\n"))
	if err != nil {
		return err
	}
	if err := db.Model(&u).Updates(map[string]any{"password_hash": h, "disabled": false}).Error; err != nil {
		return err
	}
	fmt.Println("Password changed; existing sessions signed out.")
	return db.Delete(&model.Session{}, "user_id = ?", u.ID).Error
}
