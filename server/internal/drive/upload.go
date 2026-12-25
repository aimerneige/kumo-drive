package drive

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"gorm.io/gorm"

	"kumo/internal/apierr"
	"kumo/internal/model"
	"kumo/internal/textnorm"
)

type uploadState struct {
	sync.Mutex             // held while a chunk is written
	gone       atomic.Bool // set when the upload is dropped
}

// Read end of a chunk that stops once its upload has been dropped.
type chunkReader struct {
	io.Reader
	st *uploadState
}

func (r chunkReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	if r.st.gone.Load() {
		return 0, apierr.NotFound
	}
	return n, err
}

func (s *Service) uploadPath(id string) string { return filepath.Join(s.dir, "uploads", id) }

// StartUpload reserves space. An empty file completes at once and is returned
// as a node.
func (s *Service) StartUpload(u *model.User, parentID, name string, size int64, replace bool) (*model.Upload, *model.Node, error) {
	name, err := textnorm.Name(name)
	if err != nil {
		return nil, nil, err
	}
	if size < 0 {
		return nil, nil, apierr.BadRequest
	}
	if m := s.Settings.Get().MaxUploadSize; m > 0 && size > m {
		return nil, nil, apierr.FileTooLarge.With(apierr.Params{"max": m})
	}
	s.mu.Lock()
	var up *model.Upload
	err = s.DB.Transaction(func(tx *gorm.DB) error {
		p, err := s.target(tx, u, parentID)
		if err != nil {
			return err
		}
		if err := s.checkQuota(tx, p.OwnerID, size, ""); err != nil {
			return err
		}
		if err := s.checkNodes(tx, p.OwnerID, 1); err != nil {
			return err
		}
		up = &model.Upload{ID: model.NewID(), UserID: u.ID, OwnerID: p.OwnerID, ParentID: p.ID, Name: name, Size: size, Replace: replace}
		return tx.Create(up).Error
	})
	s.mu.Unlock()
	if err != nil {
		return nil, nil, err
	}
	f, err := os.OpenFile(s.uploadPath(up.ID), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, nil, err
	}
	f.Close()
	if size == 0 {
		n, err := s.finish(u, up)
		return up, n, err
	}
	return up, nil, nil
}

func (s *Service) GetUpload(u *model.User, id string) (*model.Upload, error) {
	var up model.Upload
	err := s.DB.Where("id = ? AND user_id = ?", id, u.ID).Take(&up).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = apierr.NotFound
	}
	return &up, err
}

// WriteChunk appends body at offset. Whatever arrives before a connection
// drops is kept, so the client can resume from Received. The node is returned
// once the last byte is in.
func (s *Service) WriteChunk(u *model.User, id string, offset int64, body io.Reader) (*model.Upload, *model.Node, error) {
	if _, err := s.GetUpload(u, id); err != nil {
		return nil, nil, err
	}
	l, _ := s.uploads.LoadOrStore(id, &uploadState{})
	st := l.(*uploadState)
	st.Lock()
	defer st.Unlock()
	up, err := s.GetUpload(u, id)
	if err != nil {
		s.uploads.Delete(id)
		return nil, nil, err
	}
	if offset != up.Received {
		return up, nil, apierr.OffsetMismatch.With(apierr.Params{"received": up.Received})
	}
	f, err := os.OpenFile(s.uploadPath(id), os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, nil, err
	}
	written, copyErr := io.Copy(f, chunkReader{io.LimitReader(body, up.Size-offset), st})
	if err := f.Close(); err != nil {
		return nil, nil, err
	}
	if st.gone.Load() {
		return nil, nil, apierr.NotFound
	}
	up.Received += written
	if err := s.DB.Model(up).Select("received", "updated_at").Updates(up).Error; err != nil {
		return nil, nil, err
	}
	if up.Received < up.Size {
		return up, nil, copyErr
	}
	n, err := s.finish(u, up)
	return up, n, err
}

func (s *Service) CancelUpload(u *model.User, id string) error {
	up, err := s.GetUpload(u, id)
	if err != nil {
		return err
	}
	s.dropUpload(up)
	return nil
}

func (s *Service) dropUpload(up *model.Upload) {
	// The row goes first: a chunk that starts later finds nothing, and one
	// already running has its state in the map.
	s.DB.Delete(up)
	if st, ok := s.uploads.LoadAndDelete(up.ID); ok {
		st.(*uploadState).gone.Store(true)
	}
	// A stalled request may keep the file open, so free its space right away.
	os.Truncate(s.uploadPath(up.ID), 0)
	os.Remove(s.uploadPath(up.ID))
}

// finish turns a complete upload into a node. Access and quota are checked
// again because either may have changed while the bytes were in flight.
func (s *Service) finish(u *model.User, up *model.Upload) (*model.Node, error) {
	tmp := s.uploadPath(up.ID)
	mt := detectMime(up.Name, tmp)
	blob := model.RandomToken(20)
	if err := os.MkdirAll(filepath.Dir(s.blobPath(blob)), 0o700); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.Rename(tmp, s.blobPath(blob)); err != nil {
		return nil, err
	}
	var n *model.Node
	var old string
	err := s.DB.Transaction(func(tx *gorm.DB) error {
		p, err := s.target(tx, u, up.ParentID)
		if err != nil {
			return err
		}
		if up.Replace {
			var ex model.Node
			err := tx.Where("live_key = ?", liveKey(p.OwnerID, p.ID, up.Name)).Take(&ex).Error
			if err == nil && !ex.IsDir {
				n, old = &ex, ex.BlobID
			} else if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		}
		delta := up.Size
		if n != nil {
			delta -= n.Size
		}
		if err := s.checkQuota(tx, p.OwnerID, delta, up.ID); err != nil {
			return err
		}
		if n != nil {
			n.BlobID, n.Size, n.Mime = blob, up.Size, mt
			err = tx.Model(n).Select("blob_id", "size", "mime", "updated_at").Updates(n).Error
		} else {
			name, e := freeName(tx, p.OwnerID, p.ID, up.Name)
			if e != nil {
				return e
			}
			n = s.newNode(p.OwnerID, u.ID, p, name)
			n.BlobID, n.Size, n.Mime = blob, up.Size, mt
			err = tx.Create(n).Error
		}
		if err != nil {
			return err
		}
		if err := addUsage(tx, p.OwnerID, delta); err != nil {
			return err
		}
		res := tx.Delete(up)
		if res.Error == nil && res.RowsAffected == 0 {
			return apierr.NotFound // cancelled meanwhile; the file may be truncated
		}
		return res.Error
	})
	if err != nil {
		os.Remove(s.blobPath(blob))
		s.dropUpload(up)
		return nil, err
	}
	s.uploads.Delete(up.ID)
	s.releaseBlobs([]string{old})
	return n, s.Touch(u, n.ID)
}

// The system MIME table differs between machines, so common types are fixed.
var mimes = map[string]string{
	".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
	".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
	".ts": "text/x-typescript", ".tsx": "text/x-typescript", ".jsx": "text/javascript", ".go": "text/x-go", ".py": "text/x-python",
	".rs": "text/x-rust", ".c": "text/x-c", ".h": "text/x-c", ".cpp": "text/x-c++", ".java": "text/x-java", ".sh": "text/x-shellscript",
	".sql": "text/x-sql", ".ini": "text/plain", ".conf": "text/plain", ".toml": "application/toml", ".yaml": "application/yaml",
	".yml": "application/yaml", ".json": "application/json", ".xml": "application/xml", ".srt": "text/plain", ".vtt": "text/vtt",
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
	".bmp": "image/bmp", ".svg": "image/svg+xml", ".heic": "image/heic", ".ico": "image/x-icon", ".tiff": "image/tiff",
	".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
	".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac", ".wav": "audio/wav",
	".pdf": "application/pdf", ".zip": "application/zip", ".7z": "application/x-7z-compressed", ".rar": "application/vnd.rar",
	".tar": "application/x-tar", ".gz": "application/gzip", ".xz": "application/x-xz",
	".doc": "application/msword", ".xls": "application/vnd.ms-excel", ".ppt": "application/vnd.ms-powerpoint",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

func detectMime(name, path string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if m := mimes[ext]; m != "" {
		return m
	}
	m := mime.TypeByExtension(ext)
	if m == "" {
		if f, err := os.Open(path); err == nil {
			defer f.Close()
			buf := make([]byte, 512)
			k, _ := io.ReadFull(f, buf)
			m = http.DetectContentType(buf[:k])
		}
	}
	m, _, _ = strings.Cut(m, ";")
	if len(m) > 127 {
		return "application/octet-stream"
	}
	return m
}
