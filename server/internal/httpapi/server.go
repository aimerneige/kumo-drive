// Package httpapi exposes the drive over JSON. Handlers return data or an
// error; errors leave as codes that the client translates.
package httpapi

import (
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"kumo/internal/apierr"
	"kumo/internal/drive"
	"kumo/internal/model"
	"kumo/internal/webui"
)

type API struct {
	db        *gorm.DB
	drive     *drive.Service
	settings  *model.SettingsStore
	dbDriver  string
	setupCode string
	logins    *limiter
	linkKey   []byte
}

type Options struct {
	DBDriver       string
	SetupCode      string
	LinkKey        []byte // signs link-password cookies
	TrustedProxies []string
}

type handler func(c *gin.Context, u *model.User) (any, error)

func New(db *gorm.DB, d *drive.Service, st *model.SettingsStore, o Options) (http.Handler, error) {
	a := &API{db: db, drive: d, settings: st, dbDriver: o.DBDriver, setupCode: o.SetupCode, logins: newLimiter(15*time.Minute, 100_000), linkKey: o.LinkKey}
	r := gin.New()
	r.HandleMethodNotAllowed = false
	if err := r.SetTrustedProxies(o.TrustedProxies); err != nil {
		return nil, err
	}
	r.Use(gin.Recovery(), headers, bodyDeadline, crossOrigin())
	api := r.Group("/api")

	anyone := func(h handler) gin.HandlerFunc { return a.wrap(h, false, false) }
	user := func(h handler) gin.HandlerFunc { return a.wrap(h, true, false) }
	admin := func(h handler) gin.HandlerFunc { return a.wrap(h, true, true) }

	api.GET("/bootstrap", anyone(a.bootstrap))
	api.POST("/setup", anyone(a.setup))
	api.POST("/auth/login", anyone(a.login))
	api.POST("/auth/register", anyone(a.register))
	api.POST("/auth/logout", anyone(a.logout))

	api.PATCH("/me", user(a.updateMe))
	api.GET("/me/usage", user(a.usage))
	api.POST("/me/password", user(a.changePassword))
	api.GET("/me/sessions", user(a.listSessions))
	api.DELETE("/me/sessions/:id", user(a.deleteSession))

	api.GET("/list/:view", user(a.list))
	api.POST("/folders", user(a.createFolder))
	api.GET("/nodes/:id", user(a.getNode))
	api.PATCH("/nodes/:id", user(a.renameNode))
	api.POST("/nodes/:id/open", user(a.openNode))
	api.GET("/nodes/:id/content", user(a.content))
	api.GET("/nodes/:id/thumb", user(a.thumb))
	api.GET("/zip", user(a.zip))
	for _, op := range []string{"move", "copy", "trash", "restore", "purge", "star"} {
		api.POST("/batch/"+op, user(a.batch(op)))
	}
	api.POST("/trash/empty", user(a.emptyTrash))

	api.POST("/uploads", user(a.startUpload))
	api.GET("/uploads/:id", user(a.getUpload))
	api.PATCH("/uploads/:id", user(a.uploadChunk))
	api.DELETE("/uploads/:id", user(a.cancelUpload))

	api.GET("/people", user(a.people))
	api.GET("/nodes/:id/sharing", user(a.sharing))
	api.PUT("/nodes/:id/shares/:user", user(a.setShare))
	api.DELETE("/nodes/:id/shares/:user", user(a.removeShare))
	api.POST("/nodes/:id/links", user(a.createLink))
	api.DELETE("/links/:id", user(a.deleteLink))

	api.GET("/admin/users", admin(a.adminUsers))
	api.POST("/admin/users", admin(a.adminCreateUser))
	api.PATCH("/admin/users/:id", admin(a.adminUpdateUser))
	api.DELETE("/admin/users/:id", admin(a.adminDeleteUser))
	api.GET("/admin/settings", admin(a.adminSettings))
	api.PUT("/admin/settings", admin(a.adminSaveSettings))
	api.GET("/admin/stats", admin(a.adminStats))
	api.GET("/admin/audit", admin(a.adminAudit))

	api.GET("/public/:token", anyone(a.publicInfo))
	api.POST("/public/:token/unlock", anyone(a.publicUnlock))
	api.GET("/public/:token/list", anyone(a.publicList))
	api.GET("/public/:token/zip", anyone(a.publicZip))
	api.GET("/public/:token/nodes/:id/content", anyone(a.publicContent))
	api.GET("/public/:token/nodes/:id/thumb", anyone(a.publicThumb))

	ui := webui.Handler()
	r.NoRoute(func(c *gin.Context) {
		if strings.HasPrefix(c.Request.URL.Path, "/api/") {
			fail(c, apierr.NotFound)
			return
		}
		ui.ServeHTTP(c.Writer, c.Request)
	})
	return r, nil
}

func headers(c *gin.Context) {
	h := c.Writer.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
	if strings.HasPrefix(c.Request.URL.Path, "/api/") {
		h.Set("Cache-Control", "no-store")
	}
}

var bodyTimeout = 30 * time.Second // shortened by tests

// Uploads may take hours, but not without any data arriving.
const uploadStall = 2 * time.Minute

// bodyDeadline stops clients that send a request body very slowly from holding
// connections open. uploadChunk replaces it with a limit on each read.
func bodyDeadline(c *gin.Context) {
	if c.Request.ContentLength != 0 {
		http.NewResponseController(c.Writer).SetReadDeadline(time.Now().Add(bodyTimeout))
	}
}

// stallReader renews the read deadline as long as data keeps arriving.
type stallReader struct {
	r  io.Reader
	rc *http.ResponseController
}

func (s stallReader) Read(p []byte) (int, error) {
	s.rc.SetReadDeadline(time.Now().Add(uploadStall))
	return s.r.Read(p)
}

// crossOrigin rejects state-changing requests from other sites (CSRF).
func crossOrigin() gin.HandlerFunc {
	p := http.NewCrossOriginProtection()
	return func(c *gin.Context) {
		if p.Check(c.Request) != nil {
			fail(c, apierr.CrossOrigin)
		}
	}
}

func (a *API) wrap(h handler, needUser, needAdmin bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request.Method != http.MethodPatch || c.ContentType() != "application/octet-stream" {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		}
		u, err := a.currentUser(c)
		if err == nil && needUser && u == nil {
			err = apierr.Unauthorized
		}
		if err == nil && needAdmin && u.Role != model.RoleAdmin {
			err = apierr.Forbidden
		}
		var out any
		if err == nil {
			out, err = h(c, u)
		}
		switch {
		case err != nil:
			fail(c, err)
		case c.Writer.Written():
		case out == nil:
			c.Status(http.StatusNoContent)
		default:
			c.JSON(http.StatusOK, out)
		}
	}
}

func fail(c *gin.Context, err error) {
	c.Abort()
	if c.Writer.Written() {
		log.Printf("%s %s: failed mid-response: %v", c.Request.Method, c.Request.URL.Path, err)
		return
	}
	var ae *apierr.Error
	if !errors.As(err, &ae) {
		if !errors.Is(err, io.ErrUnexpectedEOF) && c.Request.Context().Err() == nil {
			log.Printf("%s %s: %v", c.Request.Method, c.Request.URL.Path, err)
		}
		ae = apierr.Internal
	}
	// Headers meant for a file response must not apply to the error body.
	for _, k := range []string{"Content-Disposition", "Content-Type", "ETag"} {
		c.Writer.Header().Del(k)
	}
	c.JSON(ae.Status, gin.H{"error": ae})
}

func bind(c *gin.Context, v any) error {
	if c.ShouldBindJSON(v) != nil {
		return apierr.BadRequest
	}
	return nil
}

func (a *API) audit(c *gin.Context, u *model.User, action, target string) {
	e := model.Audit{Action: action, Target: target, IP: c.ClientIP()}
	if u != nil {
		e.ActorName = u.Username
	}
	if r := []rune(e.Target); len(r) > 255 {
		e.Target = string(r[:255])
	}
	if err := a.db.Create(&e).Error; err != nil {
		log.Printf("audit: %v", err)
	}
}
