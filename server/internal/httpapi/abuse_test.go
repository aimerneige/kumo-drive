package httpapi

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"kumo/internal/drive"
	"kumo/internal/model"
)

func (e *env) login(name, pw string) int {
	res, err := http.Post(e.srv.URL+"/api/auth/login", "application/json", strings.NewReader(fmt.Sprintf(`{"username":%q,"password":%q}`, name, pw)))
	if err != nil {
		e.t.Error(err)
		return 0
	}
	io.Copy(io.Discard, res.Body)
	res.Body.Close()
	return res.StatusCode
}

func TestParallelGuessesAreLimited(t *testing.T) {
	e := setup(t)
	e.admin()
	var mu sync.Mutex
	var wg sync.WaitGroup
	codes := map[int]int{}
	for range 100 {
		wg.Go(func() {
			c := e.login("root", "bad")
			mu.Lock()
			codes[c]++
			mu.Unlock()
		})
	}
	wg.Wait()
	e.eq(codes, map[int]int{401: maxFailures, 429: 100 - maxFailures})
	// MySQL would match these to root; they must not get their own allowance.
	for _, n := range []string{"róot", "r\u200boot"} {
		e.eq(e.login(n, "password1"), 401)
	}
}

func TestSprayingIsLimitedPerAddress(t *testing.T) {
	e := setup(t)
	a := e.admin()
	e.user(a, "mei", "member")
	for i := range maxFailuresIP {
		e.eq(e.login(fmt.Sprintf("Ü%d", i), "bad"), 401)
		if i < 20 {
			e.eq(e.login("mei", "password1"), 200) // success costs nothing
		}
	}
	e.eq(e.login("mei", "password1"), 429)
}

func TestLimiterStaysSmall(t *testing.T) {
	l := newLimiter(20*time.Millisecond, 50)
	for i := range 500 {
		l.take(fmt.Sprint(i), 1)
	}
	if len(l.m) != 50 {
		t.Fatalf("%d entries", len(l.m))
	}
	time.Sleep(30 * time.Millisecond)
	if l.take("x", 1) != nil || len(l.m) != 1 {
		t.Fatalf("expired entries kept: %d", len(l.m))
	}
	if l.take("x", 1) == nil {
		t.Fatal("not limited")
	}
	l.giveBack("x")
	if l.take("x", 1) != nil {
		t.Fatal("attempt not returned")
	}
}

func TestLoginStoresNoLongNames(t *testing.T) {
	e := setup(t)
	gin.SetMode(gin.TestMode)
	a := &API{db: e.db, settings: e.svc.Settings, drive: e.svc, logins: newLimiter(time.Minute, 10)}
	r := gin.New()
	r.POST("/", a.wrap(a.login, false, false))
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest("POST", "/", strings.NewReader(`{"username":"`+strings.Repeat("a", 500_000)+`"}`)))
	e.eq(w.Code, 401)
	for k := range a.logins.m {
		if len(k) > 100 {
			t.Fatalf("key of %d bytes", len(k))
		}
	}
}

func TestItemLimits(t *testing.T) {
	e := setup(t)
	a := e.admin()
	e.svc.MaxNodes = 6
	d := a.mkdir("", "d")
	a.mkdir(d, "x")
	a.call("POST", "/api/batch/copy", obj{"ids": []string{d, d, d}, "parent_id": ""}, "") // once
	e.eq(a.names("/api/list/folder"), "d|d (1)")
	a.call("POST", "/api/uploads", obj{"name": "f", "size": 1}, "") // pending ones count
	a.call("POST", "/api/batch/copy", obj{"ids": []string{d}, "parent_id": ""}, "too_many_items")
	a.mkdir("", "last")
	a.call("POST", "/api/folders", obj{"name": "y"}, "too_many_items")
	a.call("POST", "/api/uploads", obj{"name": "y", "size": 0}, "too_many_items")
	a.call("POST", "/api/folders", obj{"name": "d", "reuse": true}, "")
}

func TestCancelledUploadFreesSpace(t *testing.T) {
	e := setup(t)
	a := e.admin()
	const size = 4 << 20
	id := a.call("POST", "/api/uploads", obj{"name": "big", "size": size}, "")["id"].(string)
	r, w := io.Pipe()
	status := make(chan int)
	go func() {
		req, _ := http.NewRequest("PATCH", e.srv.URL+"/api/uploads/"+id+"?offset=0", r)
		req.Header.Set("Content-Type", "application/octet-stream")
		res, err := a.c.Do(req)
		if err != nil {
			status <- 0
			return
		}
		res.Body.Close()
		status <- res.StatusCode
	}()
	w.Write(make([]byte, size/2))
	path := filepath.Join(e.dir, "uploads", id)
	var f *os.File
	for range 200 { // keep our own handle to see what happens to the unlinked file
		if f, _ = os.Open(path); f != nil {
			if st, _ := f.Stat(); st.Size() > size/4 {
				break
			}
			f.Close()
		}
		time.Sleep(5 * time.Millisecond)
	}
	defer f.Close()
	a.call("DELETE", "/api/uploads/"+id, nil, "")
	st, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	e.eq(st.Size(), 0)
	go w.Write(make([]byte, size/4))
	if code := <-status; code != 404 && code != 0 {
		t.Fatalf("chunk after cancel: %d", code)
	}
	w.Close()
	e.eq(a.names("/api/list/folder"), "")
	e.eq(e.blobs(), 0)
}

func TestSlowBodiesTimeOut(t *testing.T) {
	old := bodyTimeout
	bodyTimeout = 200 * time.Millisecond
	t.Cleanup(func() { bodyTimeout = old })
	e := setup(t)
	for _, req := range []string{"POST /api/auth/login", "GET /api/bootstrap", "PATCH /api/uploads/x?offset=0"} {
		c, err := net.Dial("tcp", e.srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(c, "%s HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 50\r\n\r\n{", req)
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := io.Copy(io.Discard, c); err != nil {
			t.Errorf("%s: connection still open: %v", req, err)
		}
		c.Close()
	}
}

// resized rewrites the dimensions in a PNG header: a claim, with no pixels.
func resized(w, h uint32, depth, colour, interlace byte) []byte {
	var b bytes.Buffer
	png.Encode(&b, image.NewGray(image.Rect(0, 0, 1, 1)))
	p := b.Bytes()
	binary.BigEndian.PutUint32(p[16:], w)
	binary.BigEndian.PutUint32(p[20:], h)
	p[24], p[25], p[28] = depth, colour, interlace
	binary.BigEndian.PutUint32(p[29:], crc32.ChecksumIEEE(p[12:29]))
	return p
}

func TestThumbnailMemoryBudget(t *testing.T) {
	var j bytes.Buffer
	jpeg.Encode(&j, image.NewYCbCr(image.Rect(0, 0, 8000, 6000), image.YCbCrSubsampleRatio420), nil)
	i := bytes.Index(j.Bytes(), []byte{0xFF, 0xC0})
	progressive := bytes.Clone(j.Bytes())
	progressive[i+1] = 0xC2
	for name, c := range map[string]struct {
		data []byte
		ok   bool
	}{
		"48 MP photo":       {j.Bytes(), true},
		"48 MP progressive": {progressive, false},
		"16-bit PNG":        {resized(7000, 7000, 16, 6, 0), false},
		"interlaced PNG":    {resized(7000, 7000, 8, 6, 1), false},
		"plain PNG":         {resized(7000, 7000, 8, 6, 0), true},
	} {
		if got := drive.ThumbAffordable(bytes.NewReader(c.data)); got != c.ok {
			t.Errorf("%s: affordable = %v", name, got)
		}
	}
	e := setup(t)
	a := e.admin()
	id := a.upload("", "p.jpg", string(progressive), false)["id"].(string)
	a.call("GET", "/api/nodes/"+id+"/thumb", nil, "no_thumbnail")
	id = a.upload("", "ok.jpg", j.String(), false)["id"].(string)
	res, _ := a.raw("GET", "/api/nodes/"+id+"/thumb", nil, "")
	e.eq(res.StatusCode, 200)
}

func TestFailedLoginsExpireFromAudit(t *testing.T) {
	e := setup(t)
	old := time.Now().AddDate(0, 0, -91)
	e.db.Create(&[]model.Audit{{Action: "login_failed", CreatedAt: old}, {Action: "login_failed"}, {Action: "login", CreatedAt: old}})
	if err := e.svc.Janitor(); err != nil {
		t.Fatal(err)
	}
	var n int64
	e.db.Model(&model.Audit{}).Count(&n)
	e.eq(n, 2)
}
