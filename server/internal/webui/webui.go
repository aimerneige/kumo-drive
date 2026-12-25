// Package webui serves the built front end embedded in the binary.
package webui

import (
	"bytes"
	"compress/gzip"
	"embed"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"
)

//go:embed all:dist
var files embed.FS

type asset struct {
	once    sync.Once
	raw, gz []byte
}

func Handler() http.Handler {
	dist, _ := fs.Sub(files, "dist")
	var cache sync.Map
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if st, err := fs.Stat(dist, name); err != nil || st.IsDir() {
			if strings.HasPrefix(name, "assets/") {
				http.NotFound(w, r)
				return
			}
			name = "index.html" // client-side route
		}
		v, _ := cache.LoadOrStore(name, &asset{})
		a := v.(*asset)
		a.once.Do(func() {
			a.raw, _ = fs.ReadFile(dist, name)
			if ext := path.Ext(name); ext != ".woff2" && ext != ".png" {
				var b bytes.Buffer
				z := gzip.NewWriter(&b)
				z.Write(a.raw)
				z.Close()
				a.gz = b.Bytes()
			}
		})
		if a.raw == nil {
			http.Error(w, "The web UI is not built. Run `npm run build` in web/.", http.StatusNotFound)
			return
		}
		h := w.Header()
		if ct := mime.TypeByExtension(path.Ext(name)); ct != "" {
			h.Set("Content-Type", ct)
		}
		h.Set("Cache-Control", "no-cache")
		if strings.HasPrefix(name, "assets/") { // hashed file names
			h.Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		h.Set("Vary", "Accept-Encoding")
		body := a.raw
		if a.gz != nil && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			h.Set("Content-Encoding", "gzip")
			body = a.gz
		}
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			w.Write(body)
		}
	})
}
