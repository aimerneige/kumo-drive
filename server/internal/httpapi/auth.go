package httpapi

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"

	"kumo/internal/apierr"
	"kumo/internal/model"
)

const (
	sessionCookie = "kumo_session"
	minPassword   = 8

	// Failed sign-ins allowed per window: for one account from one address, and
	// for one address over all accounts.
	maxFailures   = 10
	maxFailuresIP = 100
)

var usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,31}$`)

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func HashPassword(pw string) (string, error) {
	if utf8.RuneCountInString(pw) < minPassword {
		return "", apierr.PasswordTooShort.With(apierr.Params{"min": minPassword})
	}
	if len(pw) > 72 {
		return "", apierr.PasswordTooLong
	}
	h, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.DefaultCost)
	return string(h), err
}

// NewUser validates and stores an account.
func NewUser(db *gorm.DB, u *model.User, password string) error {
	u.Username = strings.ToLower(strings.TrimSpace(u.Username))
	if !usernameRe.MatchString(u.Username) {
		return apierr.UsernameInvalid
	}
	u.DisplayName = cleanDisplay(u.DisplayName, u.Username)
	h, err := HashPassword(password)
	if err != nil {
		return err
	}
	u.PasswordHash = h
	err = db.Create(u).Error
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return apierr.UsernameTaken
	}
	return err
}

func cleanDisplay(s, fallback string) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) == 0 {
		return fallback
	}
	return string(r[:min(len(r), 64)])
}

func secure(c *gin.Context) bool {
	return c.Request.TLS != nil || c.GetHeader("X-Forwarded-Proto") == "https"
}

func setCookie(c *gin.Context, name, value, path string, age int) {
	http.SetCookie(c.Writer, &http.Cookie{
		Name: name, Value: value, Path: path, MaxAge: age, HttpOnly: true, Secure: secure(c), SameSite: http.SameSiteLaxMode,
	})
}

func (a *API) currentUser(c *gin.Context) (*model.User, error) {
	tok, err := c.Cookie(sessionCookie)
	if err != nil || tok == "" {
		return nil, nil
	}
	var s model.Session
	err = a.db.Take(&s, "token_hash = ? AND expires_at > ?", hashToken(tok), time.Now().UTC()).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	var u model.User
	err = a.db.Take(&u, s.UserID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && u.Disabled) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	if time.Since(s.SeenAt) > 5*time.Minute {
		a.db.Model(&s).UpdateColumns(map[string]any{"seen_at": time.Now().UTC(), "ip": c.ClientIP()})
	}
	c.Set("session", s.ID)
	return &u, nil
}

func (a *API) startSession(c *gin.Context, u *model.User) error {
	days := a.settings.Get().SessionDays
	tok, now := model.RandomToken(32), time.Now().UTC()
	ua := c.Request.UserAgent()
	s := model.Session{
		ID: model.NewID(), TokenHash: hashToken(tok), UserID: u.ID, UserAgent: strings.ToValidUTF8(ua[:min(len(ua), 255)], ""),
		IP: c.ClientIP(), SeenAt: now, ExpiresAt: now.AddDate(0, 0, days),
	}
	if err := a.db.Create(&s).Error; err != nil {
		return err
	}
	a.db.Model(u).UpdateColumn("last_login_at", now)
	setCookie(c, sessionCookie, tok, "/", days*86400)
	return nil
}

func (a *API) needsSetup() (bool, error) {
	var n int64
	err := a.db.Model(&model.User{}).Count(&n).Error
	return n == 0, err
}

func (a *API) bootstrap(c *gin.Context, u *model.User) (any, error) {
	need, err := a.needsSetup()
	if err != nil {
		return nil, err
	}
	s := a.settings.Get()
	out := gin.H{"needs_setup": need, "user": nil, "site": gin.H{
		"name": s.SiteName, "announcement": s.Announcement, "default_locale": s.DefaultLocale, "seed_color": s.SeedColor,
		"allow_registration": s.AllowRegistration, "allow_public_links": s.AllowPublicLinks, "max_upload_size": s.MaxUploadSize,
		"trash_retention_days": s.TrashRetentionDays,
	}}
	if u != nil {
		out["user"] = a.meDTO(u)
	}
	return out, nil
}

func (a *API) meDTO(u *model.User) gin.H {
	return gin.H{"id": u.ID, "username": u.Username, "display_name": u.DisplayName, "role": u.Role, "locale": u.Locale}
}

func (a *API) setup(c *gin.Context, _ *model.User) (any, error) {
	var in struct{ Code, Username, Password, Locale string }
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	need, err := a.needsSetup()
	if err != nil {
		return nil, err
	}
	if !need {
		return nil, apierr.AlreadySetup
	}
	key := "setup|" + clientNet(c)
	if err := a.logins.take(key, maxFailures); err != nil {
		return nil, err
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(in.Code)), []byte(a.setupCode)) != 1 {
		return nil, apierr.SetupCodeInvalid
	}
	a.logins.reset(key)
	u := &model.User{Username: in.Username, Role: model.RoleAdmin}
	if model.ValidLocale(in.Locale) {
		u.Locale = in.Locale
	}
	if err := NewUser(a.db, u, in.Password); err != nil {
		return nil, err
	}
	a.audit(c, u, "setup", u.Username)
	return a.meDTO(u), a.startSession(c, u)
}

// dummyHash keeps login timing the same whether or not the account exists.
var dummyHash, _ = bcrypt.GenerateFromPassword([]byte("kumo"), bcrypt.DefaultCost)

func (a *API) login(c *gin.Context, _ *model.User) (any, error) {
	var in struct{ Username, Password string }
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	name := strings.ToLower(strings.TrimSpace(in.Username))
	ip := clientNet(c)
	ipKey, key := "login|"+ip, "login|"+ip+"|"+name
	if err := a.logins.take(ipKey, maxFailuresIP); err != nil {
		return nil, err
	}
	// Only names that can exist go further. That bounds what the limiter stores,
	// and stops spellings MySQL treats as equal ("róot") from each getting their
	// own allowance.
	if !usernameRe.MatchString(name) {
		a.audit(c, nil, "login_failed", name)
		return nil, apierr.InvalidCredentials
	}
	if err := a.logins.take(key, maxFailures); err != nil {
		a.logins.giveBack(ipKey) // a locked account must not lock the address too
		return nil, err
	}
	var u model.User
	err := a.db.Take(&u, "username = ?", name).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	hash := []byte(u.PasswordHash)
	if err != nil {
		hash = dummyHash
	}
	if bcrypt.CompareHashAndPassword(hash, []byte(in.Password)) != nil || err != nil {
		a.audit(c, nil, "login_failed", name)
		return nil, apierr.InvalidCredentials
	}
	a.logins.reset(key)
	a.logins.giveBack(ipKey)
	if u.Disabled {
		return nil, apierr.AccountDisabled
	}
	a.audit(c, &u, "login", u.Username)
	return a.meDTO(&u), a.startSession(c, &u)
}

func (a *API) register(c *gin.Context, _ *model.User) (any, error) {
	s := a.settings.Get()
	need, err := a.needsSetup()
	if err != nil {
		return nil, err
	}
	if !s.AllowRegistration || need {
		return nil, apierr.RegistrationClosed
	}
	var in struct {
		Username, Password, Locale string
		DisplayName                string `json:"display_name"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	// Successes count too: this caps bulk sign-ups per address.
	key := "register|" + clientNet(c)
	if err := a.logins.take(key, maxFailures); err != nil {
		return nil, err
	}
	u := &model.User{Username: in.Username, DisplayName: in.DisplayName, Role: s.RegistrationRole}
	if model.ValidLocale(in.Locale) {
		u.Locale = in.Locale
	}
	if err := NewUser(a.db, u, in.Password); err != nil {
		if !errors.Is(err, apierr.UsernameTaken) { // that one reveals who has an account
			a.logins.giveBack(key)
		}
		return nil, err
	}
	a.audit(c, u, "register", u.Username)
	return a.meDTO(u), a.startSession(c, u)
}

func (a *API) logout(c *gin.Context, u *model.User) (any, error) {
	if u != nil {
		a.db.Delete(&model.Session{}, "id = ?", c.GetString("session"))
	}
	setCookie(c, sessionCookie, "", "/", -1)
	return nil, nil
}

func (a *API) updateMe(c *gin.Context, u *model.User) (any, error) {
	var in struct {
		DisplayName *string `json:"display_name"`
		Locale      *string `json:"locale"`
	}
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	if in.DisplayName != nil {
		u.DisplayName = cleanDisplay(*in.DisplayName, u.Username)
	}
	if in.Locale != nil {
		if *in.Locale != "" && !model.ValidLocale(*in.Locale) {
			return nil, apierr.BadRequest
		}
		u.Locale = *in.Locale
	}
	return a.meDTO(u), a.db.Model(u).Select("display_name", "locale").Updates(u).Error
}

func (a *API) usage(_ *gin.Context, u *model.User) (any, error) {
	return gin.H{"used": u.UsedBytes, "quota": a.drive.QuotaOf(u)}, nil
}

func (a *API) changePassword(c *gin.Context, u *model.User) (any, error) {
	var in struct{ Current, Password string }
	if err := bind(c, &in); err != nil {
		return nil, err
	}
	key := "password|" + u.Username
	if err := a.logins.take(key, maxFailures); err != nil {
		return nil, err
	}
	if bcrypt.CompareHashAndPassword([]byte(u.PasswordHash), []byte(in.Current)) != nil {
		return nil, apierr.PasswordWrong
	}
	a.logins.reset(key)
	h, err := HashPassword(in.Password)
	if err != nil {
		return nil, err
	}
	if err := a.db.Model(u).UpdateColumn("password_hash", h).Error; err != nil {
		return nil, err
	}
	a.audit(c, u, "password_changed", u.Username)
	return nil, a.db.Delete(&model.Session{}, "user_id = ? AND id <> ?", u.ID, c.GetString("session")).Error
}

func (a *API) listSessions(c *gin.Context, u *model.User) (any, error) {
	var all []model.Session
	if err := a.db.Where("user_id = ?", u.ID).Order("seen_at DESC").Find(&all).Error; err != nil {
		return nil, err
	}
	out := make([]gin.H, 0, len(all))
	for _, s := range all {
		out = append(out, gin.H{"id": s.ID, "user_agent": s.UserAgent, "ip": s.IP, "seen_at": s.SeenAt, "current": s.ID == c.GetString("session")})
	}
	return out, nil
}

func (a *API) deleteSession(c *gin.Context, u *model.User) (any, error) {
	return nil, a.db.Delete(&model.Session{}, "id = ? AND user_id = ?", c.Param("id"), u.ID).Error
}

// clientNet identifies a visitor for rate limiting. One IPv6 customer controls
// at least a /64, so single addresses would be free to rotate through.
func clientNet(c *gin.Context) string {
	ip, err := netip.ParseAddr(c.ClientIP())
	if err != nil {
		return c.ClientIP()
	}
	if ip = ip.Unmap(); ip.Is6() {
		p, _ := ip.WithZone("").Prefix(64)
		return p.String()
	}
	return ip.String()
}

// limiter allows a number of attempts per key until the window has passed.
// Callers take an attempt before checking a password and return it on success;
// counting afterwards would let parallel requests all slip through.
type limiter struct {
	mu     sync.Mutex
	window time.Duration
	cap    int // most keys kept, so strangers cannot fill the memory
	swept  time.Time
	m      map[string]*attempts
}

type attempts struct {
	n     int
	until time.Time
}

func newLimiter(window time.Duration, cap int) *limiter {
	return &limiter{window: window, cap: cap, swept: time.Now(), m: map[string]*attempts{}}
}

func (l *limiter) take(key string, max int) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Sub(l.swept) > l.window {
		l.swept = now
		for k, a := range l.m {
			if now.After(a.until) {
				delete(l.m, k)
			}
		}
	}
	a := l.m[key]
	if a == nil || now.After(a.until) {
		if a == nil && len(l.m) >= l.cap {
			for k := range l.m { // drop any one entry
				delete(l.m, k)
				break
			}
		}
		a = &attempts{}
		l.m[key] = a
	}
	if a.n >= max {
		return apierr.TooManyAttempts.With(apierr.Params{"minutes": int(a.until.Sub(now)/time.Minute) + 1})
	}
	a.n++
	a.until = now.Add(l.window)
	return nil
}

func (l *limiter) giveBack(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if a := l.m[key]; a != nil && a.n > 0 {
		a.n--
	}
}

func (l *limiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.m, key)
}
