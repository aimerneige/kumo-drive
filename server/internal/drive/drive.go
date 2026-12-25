// Package drive implements the file tree: access rules, structure changes,
// uploads and blob storage. It knows nothing about HTTP.
package drive

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"kumo/internal/apierr"
	"kumo/internal/model"
	"kumo/internal/textnorm"
)

const (
	maxDepth  = 40 // keeps Path inside its indexed column
	batchSize = 200
	liveOnly  = "trashed_by = ''"
	// One copy is one transaction held in memory while all other changes wait.
	maxCopy = 20_000
	// Failed sign-ins are written by strangers, so they must not pile up forever.
	failedLoginDays = 90
)

type Perm int

const (
	None Perm = iota
	Read
	Write
	Own
)

func (p Perm) String() string { return [...]string{"none", "read", "write", "own"}[p] }

type Service struct {
	DB       *gorm.DB
	Settings *model.SettingsStore
	dir      string
	// mu serialises every change to the tree or to blob references. The server
	// is a single process, so this is enough to rule out move cycles and a blob
	// being freed while a copy of it is made.
	mu      sync.Mutex
	uploads sync.Map // upload ID -> *uploadState
	// MaxNodes limits files and folders per owner, trash included; 0 is no
	// limit. Folders and empty files take no quota but do cost memory and time.
	MaxNodes int64
	thumbs   chan struct{}
}

func New(db *gorm.DB, st *model.SettingsStore, dataDir string) (*Service, error) {
	for _, d := range []string{"blobs", "uploads", "thumbs"} {
		if err := os.MkdirAll(filepath.Join(dataDir, d), 0o700); err != nil {
			return nil, err
		}
	}
	return &Service{DB: db, Settings: st, dir: dataDir, thumbs: make(chan struct{}, 1), MaxNodes: 200_000}, nil
}

func (s *Service) Dir() string { return s.dir }

func (s *Service) blobPath(id string) string { return filepath.Join(s.dir, "blobs", id[:2], id) }

func (s *Service) OpenBlob(n *model.Node) (*os.File, error) {
	f, err := os.Open(s.blobPath(n.BlobID))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, apierr.NotFound
	}
	return f, err
}

func now() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }

func liveKey(owner uint, parent, name string) *string {
	if parent == "" {
		parent = fmt.Sprintf("root:%d", owner)
	}
	h := sha256.Sum256([]byte(parent + "\x00" + name))
	k := hex.EncodeToString(h[:])
	return &k
}

// ---- access ----

// Access is what one user may do with one node.
type Access struct {
	Perm Perm
	// Parent is the permission on the containing folder. Removing something
	// changes its folder, so that is what trash and move check: an editor of a
	// shared folder may delete its contents but not the shared folder itself.
	Parent Perm
	// Root is the index in Ancestors() of the outermost node the user can see.
	Root int
}

func (a Access) CanRemove() bool { return a.Perm == Own || a.Parent >= Write }

// AccessTo resolves access for many nodes with one query.
func (s *Service) AccessTo(db *gorm.DB, u *model.User, nodes ...*model.Node) (map[string]Access, error) {
	var ids []string
	seen := map[string]bool{}
	for _, n := range nodes {
		if n.OwnerID == u.ID {
			continue
		}
		for _, id := range n.Ancestors() {
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	granted := map[string]Perm{}
	for chunk := range slices.Chunk(ids, batchSize) {
		var shares []model.Share
		if err := db.Where("user_id = ? AND node_id IN ?", u.ID, chunk).Find(&shares).Error; err != nil {
			return nil, err
		}
		for _, sh := range shares {
			granted[sh.NodeID] = Read
			if sh.CanWrite && u.Role.CanWrite() {
				granted[sh.NodeID] = Write
			}
		}
	}
	out := make(map[string]Access, len(nodes))
	for _, n := range nodes {
		if n.OwnerID == u.ID {
			a := Access{Own, Own, 0}
			if !u.Role.CanWrite() {
				a.Perm, a.Parent = Read, Read
			}
			out[n.ID] = a
			continue
		}
		a := Access{Root: -1}
		chain := n.Ancestors()
		for i, id := range chain {
			p := granted[id]
			if p != None && a.Root < 0 {
				a.Root = i
			}
			a.Perm = max(a.Perm, p)
			if i < len(chain)-1 {
				a.Parent = max(a.Parent, p)
			}
		}
		if n.TrashedBy != "" {
			a = Access{Root: -1}
		}
		out[n.ID] = a
	}
	return out, nil
}

// Get loads a node the user holds at least `need` on. Missing and invisible
// nodes are indistinguishable to the caller.
func (s *Service) Get(db *gorm.DB, u *model.User, id string, need Perm) (*model.Node, Access, error) {
	var n model.Node
	if err := db.First(&n, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			err = apierr.NotFound
		}
		return nil, Access{}, err
	}
	m, err := s.AccessTo(db, u, &n)
	if err != nil {
		return nil, Access{}, err
	}
	a := m[n.ID]
	switch {
	case a.Perm == None:
		return nil, a, apierr.NotFound
	case a.Perm < need:
		return nil, a, apierr.Forbidden
	case need >= Write && n.TrashedBy != "":
		return nil, a, apierr.InTrash
	}
	return &n, a, nil
}

// target resolves the folder that something is about to be put in. An empty
// ID is the user's own top level, returned as a pseudo-node.
func (s *Service) target(db *gorm.DB, u *model.User, id string) (*model.Node, error) {
	if !u.Role.CanWrite() {
		return nil, apierr.Forbidden
	}
	if id == "" {
		return &model.Node{OwnerID: u.ID, Path: "/", IsDir: true}, nil
	}
	n, _, err := s.Get(db, u, id, Write)
	if err == nil && !n.IsDir {
		err = apierr.NotAFolder
	}
	return n, err
}

// ---- helpers used inside transactions ----

func depth(path string) int { return strings.Count(path, "/") - 1 }

func freeName(tx *gorm.DB, owner uint, parent, name string) (string, error) {
	base, ext := textnorm.SplitExt(name)
	try := name
	for i := 1; ; i++ {
		var c int64
		if err := tx.Model(&model.Node{}).Where("live_key = ?", liveKey(owner, parent, try)).Count(&c).Error; err != nil {
			return "", err
		}
		if c == 0 {
			return try, nil
		}
		// A bare number reads the same in every language, unlike "Copy of".
		suffix := fmt.Sprintf(" (%d)", i)
		b := []rune(base)
		if room := textnorm.MaxNameRunes - len([]rune(ext)) - len(suffix); len(b) > room {
			b = b[:max(room, 0)]
		}
		try = string(b) + suffix + ext
	}
}

func addUsage(tx *gorm.DB, owner uint, delta int64) error {
	if delta == 0 {
		return nil
	}
	return tx.Model(&model.User{}).Where("id = ?", owner).
		UpdateColumn("used_bytes", gorm.Expr("used_bytes + ?", delta)).Error
}

// checkQuota fails if owner cannot take `extra` more bytes, counting space
// already promised to uploads in progress other than skipUpload.
func (s *Service) checkQuota(tx *gorm.DB, owner uint, extra int64, skipUpload string) error {
	var u model.User
	if err := tx.First(&u, owner).Error; err != nil {
		return err
	}
	limit := s.QuotaOf(&u)
	if limit == 0 {
		return nil
	}
	var pending int64
	if err := tx.Model(&model.Upload{}).Where("owner_id = ? AND id <> ?", owner, skipUpload).
		Select("COALESCE(SUM(size), 0)").Scan(&pending).Error; err != nil {
		return err
	}
	if free := limit - u.UsedBytes - pending; extra > free {
		return apierr.QuotaExceeded.With(apierr.Params{"needed": extra, "available": max(free, 0)})
	}
	return nil
}

// checkNodes fails if owner cannot take `extra` more files or folders.
func (s *Service) checkNodes(tx *gorm.DB, owner uint, extra int64) error {
	if s.MaxNodes == 0 {
		return nil
	}
	var nodes, pending int64
	if err := tx.Model(&model.Node{}).Where("owner_id = ?", owner).Count(&nodes).Error; err != nil {
		return err
	}
	if err := tx.Model(&model.Upload{}).Where("owner_id = ?", owner).Count(&pending).Error; err != nil {
		return err
	}
	if nodes+pending+extra > s.MaxNodes {
		return apierr.TooManyItems.With(apierr.Params{"max": s.MaxNodes})
	}
	return nil
}

// QuotaOf returns the effective quota in bytes, 0 meaning unlimited.
func (s *Service) QuotaOf(u *model.User) int64 {
	if u.QuotaBytes != nil {
		return *u.QuotaBytes
	}
	return s.Settings.Get().DefaultQuota
}

func (s *Service) newNode(owner, creator uint, parent *model.Node, name string) *model.Node {
	id := model.NewID()
	return &model.Node{
		ID: id, OwnerID: owner, ParentID: parent.ID, Path: parent.Path + id + "/", Name: name,
		Search: textnorm.Fold(name), LiveKey: liveKey(owner, parent.ID, name), CreatedBy: creator,
	}
}

// releaseBlobs deletes blobs no node refers to any more. Call with mu held,
// after the transaction that dropped the references has committed.
func (s *Service) releaseBlobs(ids []string) {
	for _, id := range ids {
		var c int64
		if id == "" || s.DB.Model(&model.Node{}).Where("blob_id = ?", id).Count(&c).Error != nil || c > 0 {
			continue
		}
		os.Remove(s.blobPath(id))
		os.Remove(s.thumbPath(id))
	}
}

// ---- structure changes ----

// CreateFolder makes a folder. With reuse set, an existing folder of that name
// is returned instead of a conflict, which folder uploads rely on.
func (s *Service) CreateFolder(u *model.User, parentID, name string, reuse bool) (*model.Node, error) {
	name, err := textnorm.Name(name)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var out *model.Node
	err = s.DB.Transaction(func(tx *gorm.DB) error {
		p, err := s.target(tx, u, parentID)
		if err != nil {
			return err
		}
		if depth(p.Path) >= maxDepth-1 {
			return apierr.FolderTooDeep.With(apierr.Params{"max": maxDepth})
		}
		var ex model.Node
		err = tx.Where("live_key = ?", liveKey(p.OwnerID, p.ID, name)).Take(&ex).Error
		if err == nil {
			if reuse && ex.IsDir {
				out = &ex
				return nil
			}
			return apierr.NameConflict.With(apierr.Params{"name": name})
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := s.checkNodes(tx, p.OwnerID, 1); err != nil {
			return err
		}
		out = s.newNode(p.OwnerID, u.ID, p, name)
		out.IsDir = true
		return tx.Create(out).Error
	})
	return out, err
}

func (s *Service) Rename(u *model.User, id, name string) error {
	name, err := textnorm.Name(name)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DB.Transaction(func(tx *gorm.DB) error {
		n, _, err := s.Get(tx, u, id, Write)
		if err != nil || n.Name == name {
			return err
		}
		err = tx.Model(n).Updates(map[string]any{
			"name": name, "search": textnorm.Fold(name), "live_key": liveKey(n.OwnerID, n.ParentID, name),
		}).Error
		if errors.Is(err, gorm.ErrDuplicatedKey) {
			return apierr.NameConflict.With(apierr.Params{"name": name})
		}
		return err
	})
}

func (s *Service) maxDepthUnder(tx *gorm.DB, n *model.Node) (int, error) {
	var paths []string
	err := tx.Model(&model.Node{}).Where("path LIKE ?", n.Path+"%").Pluck("path", &paths).Error
	d := 0
	for _, p := range paths {
		d = max(d, depth(p))
	}
	return d - depth(n.Path) + 1, err
}

// Move puts nodes into another folder of the same owner. Clashing names get a
// number rather than failing halfway through a selection.
func (s *Service) Move(u *model.User, ids []string, parentID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DB.Transaction(func(tx *gorm.DB) error {
		dst, err := s.target(tx, u, parentID)
		if err != nil {
			return err
		}
		for _, id := range ids {
			n, a, err := s.Get(tx, u, id, Write)
			if err != nil {
				return err
			}
			switch {
			case !a.CanRemove():
				return apierr.Forbidden
			case n.OwnerID != dst.OwnerID:
				return apierr.MoveAcrossOwners
			case strings.HasPrefix(dst.Path, n.Path):
				return apierr.MoveIntoSelf
			case n.ParentID == dst.ID:
				continue
			}
			if n.IsDir {
				d, err := s.maxDepthUnder(tx, n)
				if err != nil {
					return err
				}
				if depth(dst.Path)+d >= maxDepth {
					return apierr.FolderTooDeep.With(apierr.Params{"max": maxDepth})
				}
			}
			name, err := freeName(tx, n.OwnerID, dst.ID, n.Name)
			if err != nil {
				return err
			}
			if err := relocate(tx, n, dst, name); err != nil {
				return err
			}
		}
		return nil
	})
}

// relocate rewrites a subtree's paths. IDs are unique, so the old prefix can
// only occur at the start and REPLACE, which all three databases have, is exact.
func relocate(tx *gorm.DB, n, dst *model.Node, name string) error {
	newPath := dst.Path + n.ID + "/"
	if err := tx.Model(&model.Node{}).Where("path LIKE ?", n.Path+"%").
		UpdateColumn("path", gorm.Expr("REPLACE(path, ?, ?)", n.Path, newPath)).Error; err != nil {
		return err
	}
	return tx.Model(&model.Node{}).Where("id = ?", n.ID).UpdateColumns(map[string]any{
		"parent_id": dst.ID, "name": name, "search": textnorm.Fold(name), "live_key": liveKey(dst.OwnerID, dst.ID, name),
	}).Error
}

// subtree lists n and its live descendants, parents before children.
func subtree(tx *gorm.DB, n *model.Node) ([]*model.Node, error) {
	var all []*model.Node
	err := tx.Where("path LIKE ? AND trashed_by = ?", n.Path+"%", n.TrashedBy).Find(&all).Error
	slices.SortFunc(all, func(a, b *model.Node) int { return depth(a.Path) - depth(b.Path) })
	return all, err
}

// Copy duplicates nodes; file contents are shared, not rewritten.
func (s *Service) Copy(u *model.User, ids []string, parentID string) error {
	ids = slices.Compact(slices.Sorted(slices.Values(ids)))
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DB.Transaction(func(tx *gorm.DB) error {
		dst, err := s.target(tx, u, parentID)
		if err != nil {
			return err
		}
		var copied int64
		for _, id := range ids {
			src, _, err := s.Get(tx, u, id, Read)
			if err != nil {
				return err
			}
			if src.TrashedBy != "" {
				return apierr.InTrash
			}
			if strings.HasPrefix(dst.Path, src.Path) {
				return apierr.MoveIntoSelf
			}
			var count int64
			if err := tx.Model(&model.Node{}).Where("path LIKE ? AND "+liveOnly, src.Path+"%").Count(&count).Error; err != nil {
				return err
			}
			if copied += count; copied > maxCopy {
				return apierr.CopyTooLarge.With(apierr.Params{"max": maxCopy})
			}
			if err := s.checkNodes(tx, dst.OwnerID, count); err != nil {
				return err
			}
			all, err := subtree(tx, src)
			if err != nil {
				return err
			}
			var total int64
			made := map[string]*model.Node{src.ParentID: dst}
			batch := make([]*model.Node, 0, len(all))
			for i, o := range all {
				name, parent := o.Name, made[o.ParentID]
				if i == 0 {
					if name, err = freeName(tx, dst.OwnerID, dst.ID, name); err != nil {
						return err
					}
				}
				c := s.newNode(dst.OwnerID, u.ID, parent, name)
				if depth(c.Path) >= maxDepth {
					return apierr.FolderTooDeep.With(apierr.Params{"max": maxDepth})
				}
				c.IsDir, c.Size, c.Mime, c.BlobID = o.IsDir, o.Size, o.Mime, o.BlobID
				made[o.ID] = c
				batch = append(batch, c)
				total += o.Size
			}
			if err := s.checkQuota(tx, dst.OwnerID, total, ""); err != nil {
				return err
			}
			if err := tx.CreateInBatches(batch, batchSize).Error; err != nil {
				return err
			}
			if err := addUsage(tx, dst.OwnerID, total); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Service) Trash(u *model.User, ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DB.Transaction(func(tx *gorm.DB) error {
		for _, id := range ids {
			n, a, err := s.Get(tx, u, id, Write)
			if errors.Is(err, apierr.InTrash) {
				continue // its folder was part of the same selection
			}
			if err != nil {
				return err
			}
			if !a.CanRemove() {
				return apierr.Forbidden
			}
			// Items already in the trash keep their own marker, so restoring this
			// folder later does not bring them back too.
			if err := tx.Model(&model.Node{}).Where("path LIKE ? AND "+liveOnly, n.Path+"%").
				UpdateColumns(map[string]any{"trashed_by": n.ID, "trashed_at": now()}).Error; err != nil {
				return err
			}
			if err := tx.Model(&model.Node{}).Where("id = ?", n.ID).UpdateColumn("live_key", nil).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

// trashRoot loads an item from the user's own trash.
func (s *Service) trashRoot(tx *gorm.DB, u *model.User, id string) (*model.Node, error) {
	var n model.Node
	err := tx.Where("id = ? AND owner_id = ? AND trashed_by = id", id, u.ID).Take(&n).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		err = apierr.NotFound
	}
	if err == nil && !u.Role.CanWrite() {
		err = apierr.Forbidden
	}
	return &n, err
}

func (s *Service) Restore(u *model.User, ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.DB.Transaction(func(tx *gorm.DB) error {
		for _, id := range ids {
			n, err := s.trashRoot(tx, u, id)
			if err != nil {
				return err
			}
			dst := &model.Node{OwnerID: u.ID, Path: "/", IsDir: true}
			if n.ParentID != "" {
				var p model.Node
				err := tx.Where("id = ? AND "+liveOnly, n.ParentID).Take(&p).Error
				if err == nil {
					dst = &p
				} else if !errors.Is(err, gorm.ErrRecordNotFound) {
					return err
				} // folder gone too: restore to the top level
			}
			name, err := freeName(tx, n.OwnerID, dst.ID, n.Name)
			if err != nil {
				return err
			}
			if err := tx.Model(&model.Node{}).Where("trashed_by = ?", n.ID).
				UpdateColumns(map[string]any{"trashed_by": "", "trashed_at": nil}).Error; err != nil {
				return err
			}
			if err := relocate(tx, n, dst, name); err != nil {
				return err
			}
		}
		return nil
	})
}

// purge permanently deletes subtrees. Call with mu held.
func (s *Service) purge(roots []*model.Node) error {
	for _, n := range roots {
		var blobs []string
		err := s.DB.Transaction(func(tx *gorm.DB) error {
			var all []model.Node
			if err := tx.Select("id", "size", "blob_id").Where("path LIKE ?", n.Path+"%").Find(&all).Error; err != nil {
				return err
			}
			var total int64
			for chunk := range slices.Chunk(all, batchSize) {
				ids := make([]string, len(chunk))
				for i, c := range chunk {
					ids[i] = c.ID
					total += c.Size
					if c.BlobID != "" {
						blobs = append(blobs, c.BlobID)
					}
				}
				for _, m := range []any{&model.Share{}, &model.Link{}, &model.Star{}, &model.Recent{}} {
					if err := tx.Where("node_id IN ?", ids).Delete(m).Error; err != nil {
						return err
					}
				}
				if err := tx.Where("id IN ?", ids).Delete(&model.Node{}).Error; err != nil {
					return err
				}
			}
			return addUsage(tx, n.OwnerID, -total)
		})
		if err != nil {
			return err
		}
		s.releaseBlobs(blobs)
	}
	return nil
}

func (s *Service) Purge(u *model.User, ids []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var roots []*model.Node
	for _, id := range ids {
		n, err := s.trashRoot(s.DB, u, id)
		if err != nil {
			return err
		}
		roots = append(roots, n)
	}
	return s.purge(roots)
}

func (s *Service) EmptyTrash(u *model.User) error {
	if !u.Role.CanWrite() {
		return apierr.Forbidden
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.purgeWhere("owner_id = ? AND trashed_by = id", u.ID)
}

func (s *Service) purgeWhere(cond string, args ...any) error {
	var roots []*model.Node
	if err := s.DB.Where(cond, args...).Find(&roots).Error; err != nil {
		return err
	}
	return s.purge(roots)
}

// Touch records that the user opened a node, for the Recent view.
func (s *Service) Touch(u *model.User, nodeID string) error {
	return s.DB.Clauses(clause.OnConflict{UpdateAll: true}).
		Create(&model.Recent{UserID: u.ID, NodeID: nodeID, At: now()}).Error
}

// DeleteUser removes an account, handing its files to heir or deleting them.
func (s *Service) DeleteUser(id uint, heir *model.User) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var u model.User
	if err := s.DB.First(&u, id).Error; err != nil {
		return err
	}
	cond, args := "owner_id = ? AND parent_id = ''", []any{id}
	if heir != nil {
		cond = "owner_id = ? AND trashed_by = id" // only live files are handed over
	}
	if err := s.purgeWhere(cond, args...); err != nil {
		return err
	}
	var ups []model.Upload
	s.DB.Where("user_id = ? OR owner_id = ?", id, id).Find(&ups)
	for _, up := range ups {
		s.dropUpload(&up)
	}
	return s.DB.Transaction(func(tx *gorm.DB) error {
		if heir != nil {
			var tops []*model.Node
			if err := tx.Where("owner_id = ? AND parent_id = ''", id).Find(&tops).Error; err != nil {
				return err
			}
			if len(tops) > 0 {
				name, err := freeName(tx, heir.ID, "", u.Username)
				if err != nil {
					return err
				}
				box := s.newNode(heir.ID, heir.ID, &model.Node{Path: "/"}, name)
				box.IsDir = true
				if err := tx.Create(box).Error; err != nil {
					return err
				}
				if err := tx.Model(&model.Node{}).Where("owner_id = ?", id).UpdateColumn("owner_id", heir.ID).Error; err != nil {
					return err
				}
				for _, n := range tops {
					n.OwnerID = heir.ID
					if err := relocate(tx, n, box, n.Name); err != nil {
						return err
					}
				}
				var used int64
				if err := tx.Model(&model.User{}).Where("id = ?", id).Pluck("used_bytes", &used).Error; err != nil {
					return err
				}
				if err := addUsage(tx, heir.ID, used); err != nil {
					return err
				}
			}
		}
		for _, m := range []any{&model.Session{}, &model.Share{}, &model.Star{}, &model.Recent{}} {
			if err := tx.Where("user_id = ?", id).Delete(m).Error; err != nil {
				return err
			}
		}
		if err := tx.Where("created_by = ?", id).Delete(&model.Link{}).Error; err != nil {
			return err
		}
		return tx.Delete(&model.User{}, id).Error
	})
}

// Janitor removes expired trash, abandoned uploads and old sessions.
func (s *Service) Janitor() error {
	var ups []model.Upload
	if err := s.DB.Where("updated_at < ?", now().Add(-24*time.Hour)).Find(&ups).Error; err != nil {
		return err
	}
	for _, up := range ups {
		s.dropUpload(&up)
	}
	if err := s.DB.Where("expires_at < ?", now()).Delete(&model.Session{}).Error; err != nil {
		return err
	}
	if err := s.DB.Where("action = ? AND created_at < ?", "login_failed", now().AddDate(0, 0, -failedLoginDays)).Delete(&model.Audit{}).Error; err != nil {
		return err
	}
	if days := s.Settings.Get().TrashRetentionDays; days > 0 {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.purgeWhere("trashed_by = id AND trashed_at < ?", now().AddDate(0, 0, -days))
	}
	return nil
}
