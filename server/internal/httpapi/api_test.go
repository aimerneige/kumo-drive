package httpapi

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"kumo/internal/drive"
	"kumo/internal/model"
)

// Runs on SQLite unless KUMO_TEST_DRIVER and KUMO_TEST_DSN point elsewhere.
// That database is wiped, so use a throwaway one.
type env struct {
	t   *testing.T
	srv *httptest.Server
	db  *gorm.DB
	svc *drive.Service
	dir string
}

type client struct {
	e *env
	c *http.Client
}

type obj = map[string]any

func setup(t *testing.T) *env {
	t.Helper()
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	driver, dsn := os.Getenv("KUMO_TEST_DRIVER"), os.Getenv("KUMO_TEST_DSN")
	if driver == "" {
		driver, dsn = "sqlite", filepath.Join(dir, "t.db")
	}
	db, err := model.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	if driver != "sqlite" {
		tables, _ := db.Migrator().GetTables()
		for _, n := range tables {
			if err := db.Migrator().DropTable(n); err != nil {
				t.Fatal(err)
			}
		}
		if db, err = model.Open(driver, dsn); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { d, _ := db.DB(); d.Close() })
	st, err := model.NewSettingsStore(db)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := drive.New(db, st, dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := New(db, svc, st, Options{DBDriver: driver, SetupCode: "code", LinkKey: []byte("k")})
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t, httptest.NewServer(h), db, svc, dir}
	t.Cleanup(e.srv.Close)
	return e
}

type jar struct {
	mu sync.Mutex
	m  map[string]*http.Cookie
}

func (j *jar) SetCookies(_ *url.URL, cs []*http.Cookie) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for _, c := range cs {
		j.m[c.Name] = c
	}
}
func (j *jar) Cookies(*url.URL) (out []*http.Cookie) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for _, c := range j.m {
		out = append(out, c)
	}
	return
}

func (e *env) client() *client {
	return &client{e, &http.Client{Jar: &jar{m: map[string]*http.Cookie{}}}}
}

func (c *client) raw(method, path string, body io.Reader, ct string) (*http.Response, []byte) {
	c.e.t.Helper()
	req, _ := http.NewRequest(method, c.e.srv.URL+path, body)
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	res, err := c.c.Do(req)
	if err != nil {
		c.e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, b
}

// call expects success ("") or a specific error code.
func (c *client) call(method, path string, in any, wantCode string) obj {
	c.e.t.Helper()
	b, _ := json.Marshal(in)
	res, out := c.raw(method, path, bytes.NewReader(b), "application/json")
	var v any
	json.Unmarshal(out, &v)
	m, _ := v.(obj)
	if l, ok := v.([]any); ok {
		m = obj{"items": l}
	}
	code := ""
	if er, ok := m["error"].(obj); ok {
		code = er["code"].(string)
	}
	if code != wantCode || (wantCode == "") != (res.StatusCode < 300) {
		c.e.t.Fatalf("%s %s: got %d %q, want code %q: %s", method, path, res.StatusCode, code, wantCode, out)
	}
	return m
}

func (e *env) admin() *client {
	c := e.client()
	c.call("POST", "/api/setup", obj{"code": "nope", "username": "root", "password": "password1"}, "setup_code_invalid")
	c.call("POST", "/api/setup", obj{"code": "code", "username": "root", "password": "password1", "locale": "ja"}, "")
	return c
}

func (e *env) user(admin *client, name, role string) (*client, uint) {
	u := admin.call("POST", "/api/admin/users", obj{"username": name, "password": "password1", "role": role}, "")
	c := e.client()
	c.call("POST", "/api/auth/login", obj{"username": strings.ToUpper(name), "password": "password1"}, "")
	return c, uint(u["id"].(float64))
}

func (c *client) mkdir(parent, name string) string {
	c.e.t.Helper()
	return c.call("POST", "/api/folders", obj{"parent_id": parent, "name": name}, "")["id"].(string)
}

func (c *client) upload(parent, name, data string, replace bool) obj {
	c.e.t.Helper()
	up := c.call("POST", "/api/uploads", obj{"parent_id": parent, "name": name, "size": len(data), "replace": replace}, "")
	if n, ok := up["node"].(obj); ok {
		return n
	}
	_, b := c.raw("PATCH", fmt.Sprintf("/api/uploads/%s?offset=0", up["id"]), strings.NewReader(data), "application/octet-stream")
	var out obj
	json.Unmarshal(b, &out)
	n, ok := out["node"].(obj)
	if !ok {
		c.e.t.Fatalf("upload: %s", b)
	}
	return n
}

func (c *client) names(path string) string {
	c.e.t.Helper()
	var out []string
	for _, i := range c.call("GET", path, nil, "")["items"].([]any) {
		out = append(out, i.(obj)["name"].(string))
	}
	// order is the client's job, so compare as a set
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return strings.Join(out, "|")
}

func (e *env) eq(got, want any) {
	e.t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		e.t.Fatalf("got %v, want %v", got, want)
	}
}

func (e *env) blobs() int {
	n := 0
	filepath.Walk(filepath.Join(e.dir, "blobs"), func(_ string, i os.FileInfo, _ error) error {
		if !i.IsDir() {
			n++
		}
		return nil
	})
	return n
}

func q(s string) string { return url.QueryEscape(s) }

func TestTreeLifecycle(t *testing.T) {
	e := setup(t)
	a := e.admin()
	docs := a.mkdir("", "文档")
	sub := a.mkdir(docs, "サブ")
	a.call("POST", "/api/folders", obj{"name": "文档"}, "name_conflict")
	e.eq(a.call("POST", "/api/folders", obj{"name": "文档", "reuse": true}, "")["id"], docs)
	for _, bad := range []string{"", " ", "..", "a/b", "a\\b", "x\u202Etxt", "a\x00b"} {
		a.call("POST", "/api/folders", obj{"name": bad}, "name_invalid")
	}
	a.call("POST", "/api/folders", obj{"name": strings.Repeat("字", 256)}, "name_too_long")

	f := a.upload(sub, "a.txt", "hello", false)
	fid := f["id"].(string)
	e.eq(a.upload(sub, "a.txt", "again", false)["name"], "a (1).txt")
	e.eq(a.upload(sub, "a.txt", "replaced", true)["id"], fid)
	e.eq(e.blobs(), 2) // the replaced blob is gone
	_, b := a.raw("GET", "/api/nodes/"+fid+"/content", nil, "")
	e.eq(string(b), "replaced")
	e.eq(a.upload(sub, "empty", "", false)["size"], 0)
	e.eq(a.call("GET", "/api/me/usage", nil, "")["used"], 13)

	// move: cycles rejected, paths rewritten, clashes numbered
	a.call("POST", "/api/batch/move", obj{"ids": []string{docs}, "parent_id": sub}, "move_into_self")
	a.call("POST", "/api/batch/move", obj{"ids": []string{docs}, "parent_id": docs}, "move_into_self")
	other := a.mkdir("", "other")
	a.mkdir(other, "サブ")
	a.call("POST", "/api/batch/move", obj{"ids": []string{sub}, "parent_id": other}, "")
	e.eq(a.names("/api/list/folder?id="+other), "サブ|サブ (1)")
	path := a.call("GET", "/api/list/folder?id="+sub, nil, "")["path"].([]any)
	e.eq(len(path), 2)
	e.eq(path[0].(obj)["name"], "other")

	// copy shares blobs and counts towards usage
	before := e.blobs()
	a.call("POST", "/api/batch/copy", obj{"ids": []string{other}, "parent_id": ""}, "")
	e.eq(e.blobs(), before)
	e.eq(a.call("GET", "/api/me/usage", nil, "")["used"], 26)
	e.eq(a.names("/api/list/folder"), "other|other (1)|文档")

	a.call("PATCH", "/api/nodes/"+docs, obj{"name": "other"}, "name_conflict")
	a.call("PATCH", "/api/nodes/"+docs, obj{"name": "Docs"}, "")

	// trash: contents vanish everywhere; separately trashed items stay trashed
	a.call("POST", "/api/batch/trash", obj{"ids": []string{fid}}, "")
	a.call("POST", "/api/batch/trash", obj{"ids": []string{other}}, "")
	e.eq(a.names("/api/list/trash"), "a.txt|other")
	a.call("GET", "/api/list/folder?id="+sub, nil, "in_trash")
	a.mkdir("", "other") // the name is free again
	a.call("POST", "/api/batch/restore", obj{"ids": []string{other}}, "")
	e.eq(a.names("/api/list/folder"), "Docs|other|other (1)|other (2)")
	e.eq(a.names("/api/list/folder?id="+sub), "a (1).txt|empty")
	a.call("POST", "/api/batch/purge", obj{"ids": []string{other}}, "not_found") // not in trash

	// purging the folder takes the trashed file inside it too
	a.call("POST", "/api/batch/trash", obj{"ids": []string{other}}, "")
	a.call("POST", "/api/batch/purge", obj{"ids": []string{other}}, "")
	e.eq(a.names("/api/list/trash"), "")
	e.eq(a.call("GET", "/api/me/usage", nil, "")["used"], 13)
	e.eq(e.blobs(), 3) // two shared with the copy, plus its empty file

	// restoring when the original folder is gone lands at the top level
	p := a.mkdir("", "p")
	k := a.mkdir(p, "k")
	a.call("POST", "/api/batch/trash", obj{"ids": []string{k}}, "")
	a.call("POST", "/api/batch/trash", obj{"ids": []string{p}}, "")
	a.call("POST", "/api/batch/restore", obj{"ids": []string{k}}, "")
	if !strings.Contains(a.names("/api/list/folder"), "|k|") {
		t.Fatal(a.names("/api/list/folder"))
	}
	a.call("POST", "/api/trash/empty", nil, "")
	e.eq(a.names("/api/list/trash"), "")

	// depth limit
	d := ""
	for i := 0; i < 39; i++ {
		d = a.mkdir(d, "d")
	}
	a.call("POST", "/api/folders", obj{"parent_id": d, "name": "d"}, "folder_too_deep")
	a.call("POST", "/api/batch/move", obj{"ids": []string{docs}, "parent_id": d}, "folder_too_deep")
}

func TestRolesAndSharing(t *testing.T) {
	e := setup(t)
	a := e.admin()
	m, mid := e.user(a, "mei", "member")
	v, vid := e.user(a, "vic", "viewer")
	o, _ := e.user(a, "oto", "member")

	top := m.mkdir("", "top")
	in := m.mkdir(top, "in")
	f := m.upload(in, "f.txt", "data", false)["id"].(string)
	secret := m.upload("", "secret.txt", "no", false)["id"].(string)

	// nobody else sees anything, administrators included
	for _, c := range []*client{a, v, o} {
		c.call("GET", "/api/nodes/"+f, nil, "not_found")
		c.call("GET", "/api/nodes/"+f+"/content", nil, "not_found")
		c.call("POST", "/api/batch/star", obj{"ids": []string{f}, "starred": true}, "not_found")
	}
	e.client().call("GET", "/api/nodes/"+f, nil, "unauthorized")
	for _, c := range []*client{m, v} {
		for _, p := range []string{"users", "settings", "stats", "audit"} {
			c.call("GET", "/api/admin/"+p, nil, "forbidden")
		}
	}
	v.call("POST", "/api/folders", obj{"name": "x"}, "forbidden")
	v.call("POST", "/api/uploads", obj{"name": "x", "size": 1}, "forbidden")

	// share a nested folder: a viewer stays read-only even if granted write
	m.call("PUT", fmt.Sprintf("/api/nodes/%s/shares/%d", in, vid), obj{"can_write": true}, "")
	m.call("PUT", fmt.Sprintf("/api/nodes/%s/shares/%d", in, mid), obj{}, "share_with_owner")
	e.eq(v.names("/api/list/shared"), "in")
	l := v.call("GET", "/api/list/folder?id="+in, nil, "")
	e.eq(len(l["path"].([]any)), 1) // "top" is not disclosed
	e.eq(l["path"].([]any)[0].(obj)["parent_id"], "")
	e.eq(l["items"].([]any)[0].(obj)["perm"], "read")
	_, b := v.raw("GET", "/api/nodes/"+f+"/content", nil, "")
	e.eq(string(b), "data")
	v.call("GET", "/api/nodes/"+top, nil, "not_found")
	v.call("GET", "/api/nodes/"+secret, nil, "not_found")
	v.call("PATCH", "/api/nodes/"+f, obj{"name": "x"}, "forbidden")
	v.call("POST", "/api/batch/trash", obj{"ids": []string{f}}, "forbidden")
	v.call("POST", "/api/uploads", obj{"parent_id": in, "name": "x", "size": 1}, "forbidden")
	v.call("GET", "/api/nodes/"+f+"/sharing", nil, "forbidden")
	v.call("GET", "/api/people", nil, "forbidden")
	e.eq(v.names("/api/list/search?q=F.TXT"), "f.txt")
	e.eq(v.names("/api/list/search?q=secret"), "")

	// an editor works inside the folder, but cannot remove the folder itself
	oid := uint(a.call("GET", "/api/admin/users", nil, "")["items"].([]any)[3].(obj)["id"].(float64))
	m.call("PUT", fmt.Sprintf("/api/nodes/%s/shares/%d", in, oid), obj{"can_write": true}, "")
	g := o.upload(in, "from-oto.txt", "12345", false)
	e.eq(g["owner"].(obj)["username"], "mei") // counted against the folder's owner
	e.eq(o.call("GET", "/api/me/usage", nil, "")["used"], 0)
	o.call("POST", "/api/batch/trash", obj{"ids": []string{in}}, "forbidden")
	o.call("POST", "/api/batch/move", obj{"ids": []string{f}, "parent_id": ""}, "move_across_owners")
	o.call("POST", "/api/batch/trash", obj{"ids": []string{g["id"].(string)}}, "")
	e.eq(m.names("/api/list/trash"), "from-oto.txt")
	e.eq(o.names("/api/list/trash"), "")
	o.call("POST", "/api/batch/purge", obj{"ids": []string{g["id"].(string)}}, "not_found")

	// only the owner decides who has access
	o.call("GET", "/api/nodes/"+f+"/sharing", nil, "forbidden")
	o.call("POST", "/api/nodes/"+f+"/links", obj{}, "forbidden")
	o.call("PUT", fmt.Sprintf("/api/nodes/%s/shares/%d", f, oid), obj{"can_write": true}, "forbidden")
	o.call("DELETE", fmt.Sprintf("/api/nodes/%s/shares/%d", in, vid), nil, "forbidden")
	link := m.call("POST", "/api/nodes/"+f+"/links", obj{}, "")["id"].(string)
	o.call("DELETE", "/api/links/"+link, nil, "forbidden")

	// revoking also clears what lies below, including rows from before that rule
	e.db.Create(&model.Share{NodeID: f, UserID: oid, CanWrite: true, CreatedBy: oid})
	e.db.Create(&model.Share{NodeID: f, UserID: vid, CreatedBy: oid})
	e.db.Create(&model.Link{ID: "old", Token: "old", NodeID: f, CreatedBy: oid})
	e.client().call("GET", "/api/public/old", nil, "link_unavailable")
	e.eq(len(m.call("GET", "/api/nodes/"+in+"/sharing", nil, "")["below"].([]any)), 4)
	m.call("DELETE", fmt.Sprintf("/api/nodes/%s/shares/%d", in, oid), nil, "")
	below := m.call("GET", "/api/nodes/"+in+"/sharing", nil, "")["below"].([]any)
	e.eq(len(below), 1) // the owner's own link stays
	e.eq(below[0].(obj)["link_id"], link)
	e.eq(v.names("/api/list/shared"), "in")
	o.call("GET", "/api/nodes/"+f, nil, "not_found")

	// leaving a share
	v.call("DELETE", fmt.Sprintf("/api/nodes/%s/shares/%d", in, vid), nil, "")
	e.eq(v.names("/api/list/shared"), "")
}

func TestPublicLinks(t *testing.T) {
	e := setup(t)
	a := e.admin()
	d := a.mkdir("", "公開")
	f := a.upload(d, "x.txt", "pub", false)["id"].(string)
	out := a.upload("", "private.txt", "priv", false)["id"].(string)
	anon := e.client()

	tok := a.call("POST", "/api/nodes/"+d+"/links", obj{"password": "pässwort"}, "")["token"].(string)
	base := "/api/public/" + tok
	for _, p := range []string{"", "/list", "/zip", "/nodes/" + f + "/content"} {
		anon.call("GET", base+p, nil, "link_password_required")
	}
	anon.call("POST", base+"/unlock", obj{"password": "bad"}, "link_password_wrong")
	anon.call("POST", base+"/unlock", obj{"password": "pässwort"}, "")
	e.eq(anon.call("GET", base, nil, "")["node"].(obj)["name"], "公開")
	e.eq(anon.names(base+"/list"), "x.txt")
	_, b := anon.raw("GET", base+"/nodes/"+f+"/content", nil, "")
	e.eq(string(b), "pub")
	anon.call("GET", base+"/nodes/"+out+"/content", nil, "not_found")
	anon.call("GET", base+"/list?id="+out, nil, "not_found")

	past := time.Now().Add(-time.Minute)
	dead := a.call("POST", "/api/nodes/"+d+"/links", obj{"expires_at": past}, "")["token"].(string)
	anon.call("GET", "/api/public/"+dead, nil, "link_unavailable")
	anon.call("GET", "/api/public/nope", nil, "link_unavailable")

	s := a.call("GET", "/api/admin/settings", nil, "")
	s["allow_public_links"] = false
	a.call("PUT", "/api/admin/settings", s, "")
	anon.call("GET", base, nil, "link_unavailable")
	a.call("POST", "/api/nodes/"+d+"/links", obj{}, "links_disabled")
}

func TestUploadResumeAndQuota(t *testing.T) {
	e := setup(t)
	a := e.admin()
	m, _ := e.user(a, "mei", "member")
	patch := func(id string, off int, data string) (int, obj) {
		res, b := m.raw("PATCH", fmt.Sprintf("/api/uploads/%s?offset=%d", id, off), strings.NewReader(data), "application/octet-stream")
		var o obj
		json.Unmarshal(b, &o)
		return res.StatusCode, o
	}
	up := m.call("POST", "/api/uploads", obj{"name": "big.bin", "size": 10}, "")["id"].(string)
	patch(up, 0, "01234")
	code, o := patch(up, 3, "xx")
	e.eq(code, 409)
	e.eq(o["error"].(obj)["params"].(obj)["received"], 5)
	e.eq(m.call("GET", "/api/uploads/"+up, nil, "")["received"], 5)
	a.call("GET", "/api/uploads/"+up, nil, "not_found") // someone else's
	_, o = patch(up, 5, "56789EXTRA")
	n := o["node"].(obj)
	e.eq(n["size"], 10)
	_, b := m.raw("GET", "/api/nodes/"+n["id"].(string)+"/content", nil, "")
	e.eq(string(b), "0123456789")

	req, _ := http.NewRequest("GET", e.srv.URL+"/api/nodes/"+n["id"].(string)+"/content", nil)
	req.Header.Set("Range", "bytes=2-4")
	res, _ := m.c.Do(req)
	b, _ = io.ReadAll(res.Body)
	res.Body.Close()
	e.eq(fmt.Sprintf("%d %s", res.StatusCode, b), "206 234")

	s := a.call("GET", "/api/admin/settings", nil, "")
	s["default_quota"], s["max_upload_size"] = 100, 85
	a.call("PUT", "/api/admin/settings", s, "")
	m.call("POST", "/api/uploads", obj{"name": "x", "size": 86}, "file_too_large")
	up = m.call("POST", "/api/uploads", obj{"name": "x", "size": 80}, "")["id"].(string)
	m.call("POST", "/api/uploads", obj{"name": "y", "size": 20}, "quota_exceeded") // reserved
	m.call("DELETE", "/api/uploads/"+up, nil, "")
	m.call("POST", "/api/uploads", obj{"name": "y", "size": 20}, "")
	left, _ := os.ReadDir(filepath.Join(e.dir, "uploads"))
	e.eq(len(left), 1)
	e.db.Model(&model.Upload{}).Where("1 = 1").UpdateColumn("updated_at", time.Now().Add(-48*time.Hour))
	if err := e.svc.Janitor(); err != nil {
		t.Fatal(err)
	}
	left, _ = os.ReadDir(filepath.Join(e.dir, "uploads"))
	e.eq(len(left), 0)
}

func TestConcurrentUploadsKeepUniqueNames(t *testing.T) {
	e := setup(t)
	a := e.admin()
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			up := a.call("POST", "/api/uploads", obj{"name": "same.txt", "size": 3}, "")
			a.raw("PATCH", fmt.Sprintf("/api/uploads/%s?offset=0", up["id"]), strings.NewReader("abc"), "application/octet-stream")
			a.call("POST", "/api/folders", obj{"name": "dir", "reuse": true}, "")
		})
	}
	wg.Wait()
	e.eq(len(strings.Split(a.names("/api/list/folder"), "|")), 13)
	e.eq(a.call("GET", "/api/me/usage", nil, "")["used"], 36)
}

func TestSearchFoldsScripts(t *testing.T) {
	e := setup(t)
	a := e.admin()
	a.upload("", "ファイル一覧.txt", "1", false)
	a.upload("", "ＡＢＣ報告.pdf", "1", false)
	a.upload("", "Straße 100%_x.md", "1", false)
	a.upload("", "か\u3099.txt", "1", false) // decomposed, as sent by macOS
	for in, want := range map[string]string{
		"ふぁいる": "ファイル一覧.txt", "ﾌｧｲﾙ": "ファイル一覧.txt", "abc": "ＡＢＣ報告.pdf", "STRASSE": "Straße 100%_x.md",
		"100%_": "Straße 100%_x.md", "が": "が.txt", "一覧 ファ": "ファイル一覧.txt", "%": "Straße 100%_x.md", "!": "", "nothing": "",
	} {
		e.eq(in+"="+a.names("/api/list/search?q="+q(in)), in+"="+want)
	}
	e.eq(a.names("/api/list/search?type=document&q=abc"), "ＡＢＣ報告.pdf")
	e.eq(a.names("/api/list/search?type=image"), "")
}

func TestContentIsSafeAndNamed(t *testing.T) {
	e := setup(t)
	a := e.admin()
	h := a.upload("", "悪い.html", "<script>alert(1)</script>", false)["id"].(string)
	res, _ := a.raw("GET", "/api/nodes/"+h+"/content", nil, "")
	e.eq(res.Header.Get("Content-Type"), "application/octet-stream")
	cd := res.Header.Get("Content-Disposition")
	if !strings.HasPrefix(cd, "attachment") || !strings.Contains(cd, "filename*=utf-8''%E6%82%AA%E3%81%84.html") {
		t.Fatal(cd)
	}
	var img bytes.Buffer
	png.Encode(&img, image.NewRGBA(image.Rect(0, 0, 1200, 600)))
	p := a.upload("", "p.png", img.String(), false)["id"].(string)
	res, b := a.raw("GET", "/api/nodes/"+p+"/thumb", nil, "")
	c, _, err := image.DecodeConfig(bytes.NewReader(b))
	e.eq(fmt.Sprint(res.StatusCode, c.Width, c.Height, err), "200 512 256 <nil>")
	bad := a.upload("", "broken.png", "not an image", false)["id"].(string)
	a.call("GET", "/api/nodes/"+bad+"/thumb", nil, "no_thumbnail")

	d := a.mkdir("", "箱")
	s := a.mkdir(d, "内")
	a.upload(s, "日本.txt", "zip!", false)
	_, b = a.raw("GET", "/api/zip?ids="+d+","+p, nil, "")
	z, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, f := range z.File {
		names = append(names, f.Name)
	}
	e.eq(strings.Join(names, ","), "箱/,箱/内/,箱/内/日本.txt,p.png")
}

func TestAccounts(t *testing.T) {
	e := setup(t)
	a := e.admin()
	a.call("POST", "/api/setup", obj{"code": "code", "username": "evil", "password": "password1"}, "already_setup")
	e.eq(a.call("GET", "/api/bootstrap", nil, "")["user"].(obj)["locale"], "ja")
	anon := e.client()
	anon.call("POST", "/api/auth/register", obj{"username": "new", "password": "password1"}, "registration_closed")
	for name, code := range map[string]string{"Ü": "username_invalid", "root": "username_taken"} {
		a.call("POST", "/api/admin/users", obj{"username": name, "password": "password1", "role": "member"}, code)
	}
	a.call("POST", "/api/admin/users", obj{"username": "ok1", "password": "short", "role": "member"}, "password_too_short")
	a.call("POST", "/api/admin/users", obj{"username": "ok1", "password": "password1", "role": "god"}, "bad_request")

	s := a.call("GET", "/api/admin/settings", nil, "")
	s["allow_registration"] = true
	s["site_name"] = obj{"en": "X", "fr-CA": "Y", "ja": ""} // unknown tags welcome
	a.call("PUT", "/api/admin/settings", s, "")
	s["seed_color"] = "red;}"
	a.call("PUT", "/api/admin/settings", s, "setting_invalid")
	e.eq(anon.call("POST", "/api/auth/register", obj{"username": "new", "password": "password1"}, "")["role"], "viewer")

	m, mid := e.user(a, "mei", "member")
	me := a.call("GET", "/api/bootstrap", nil, "")["user"].(obj)["id"]
	a.call("PATCH", fmt.Sprint("/api/admin/users/", me), obj{"role": "member"}, "cannot_edit_self")
	a.call("DELETE", fmt.Sprint("/api/admin/users/", me, "?files=delete"), nil, "cannot_edit_self")
	a.call("PATCH", fmt.Sprint("/api/admin/users/", me), obj{"role": "admin", "password": "password9"}, "password_via_settings")

	m2 := e.client()
	m2.call("POST", "/api/auth/login", obj{"username": "mei", "password": "password1"}, "")
	m.call("POST", "/api/me/password", obj{"current": "bad", "password": "password2"}, "password_wrong")
	m.call("POST", "/api/me/password", obj{"current": "password1", "password": "password2"}, "")
	m2.call("GET", "/api/me/usage", nil, "unauthorized") // other sessions end
	m.call("GET", "/api/me/usage", nil, "")

	// deleting a user can hand their files over
	d := m.mkdir("", "d")
	f := m.upload(d, "f", "12345", false)["id"].(string)
	m.upload("", "gone", "123", false)
	g := m.call("GET", "/api/list/folder", nil, "")["items"].([]any)
	for _, i := range g {
		if i.(obj)["name"] == "gone" {
			m.call("POST", "/api/batch/trash", obj{"ids": []any{i.(obj)["id"]}}, "")
		}
	}
	a.call("DELETE", fmt.Sprint("/api/admin/users/", mid), nil, "bad_request")
	a.call("DELETE", fmt.Sprint("/api/admin/users/", mid, "?files=transfer"), nil, "")
	m.call("GET", "/api/me/usage", nil, "unauthorized")
	e.eq(a.names("/api/list/folder"), "mei")
	_, b := a.raw("GET", "/api/nodes/"+f+"/content", nil, "")
	e.eq(string(b), "12345")
	e.eq(a.call("GET", "/api/me/usage", nil, "")["used"], 5)
	e.eq(e.blobs(), 1)

	x, xid := e.user(a, "xan", "member")
	x.upload(x.mkdir("", "d"), "f", "1", false)
	a.call("DELETE", fmt.Sprint("/api/admin/users/", xid, "?files=delete"), nil, "")
	e.eq(e.blobs(), 1)

	y, yid := e.user(a, "yun", "member")
	a.call("PATCH", fmt.Sprint("/api/admin/users/", yid), obj{"role": "member", "disabled": true}, "")
	y.call("GET", "/api/me/usage", nil, "unauthorized")
	y.call("POST", "/api/auth/login", obj{"username": "yun", "password": "password1"}, "account_disabled")

	for range 10 {
		anon.call("POST", "/api/auth/login", obj{"username": "root", "password": "x"}, "invalid_credentials")
	}
	anon.call("POST", "/api/auth/login", obj{"username": "root", "password": "password1"}, "too_many_attempts")
	if len(a.call("GET", "/api/admin/audit", nil, "")["items"].([]any)) < 10 {
		t.Fatal("audit log is missing entries")
	}
	a.call("GET", "/api/admin/stats", nil, "")
}

func TestCrossOriginIsRejected(t *testing.T) {
	e := setup(t)
	a := e.admin()
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/trash/empty", nil)
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	res, err := a.c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	e.eq(res.StatusCode, 403)
}

func TestTrashExpires(t *testing.T) {
	e := setup(t)
	a := e.admin()
	d := a.mkdir("", "old")
	n := a.mkdir("", "new")
	a.call("POST", "/api/batch/trash", obj{"ids": []string{d, n}}, "")
	e.db.Model(&model.Node{}).Where("id = ?", d).UpdateColumn("trashed_at", time.Now().AddDate(0, 0, -31))
	if err := e.svc.Janitor(); err != nil {
		t.Fatal(err)
	}
	e.eq(a.names("/api/list/trash"), "new")
}
