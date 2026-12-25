package drive

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"os"
	"path/filepath"
	"strconv"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"kumo/internal/apierr"
	"kumo/internal/model"
	"kumo/internal/textnorm"
)

// WriteZip streams nodes and everything below them. Files are stored, not
// deflated: most large ones are compressed already and it keeps CPU use low.
func (s *Service) WriteZip(w io.Writer, nodes []*model.Node) error {
	zw := zip.NewWriter(w)
	taken := map[string]bool{}
	for _, root := range nodes {
		name := root.Name
		for i := 1; taken[name]; i++ {
			b, e := textnorm.SplitExt(root.Name)
			name = b + " (" + strconv.Itoa(i) + ")" + e
		}
		taken[name] = true
		all, err := subtree(s.DB, root)
		if err != nil {
			return err
		}
		paths := map[string]string{}
		for _, n := range all {
			p := name
			if n.ID != root.ID {
				p = paths[n.ParentID] + "/" + n.Name
			}
			paths[n.ID] = p
			h := &zip.FileHeader{Name: p, Method: zip.Store, Modified: n.UpdatedAt}
			if n.IsDir {
				h.Name += "/"
			}
			fw, err := zw.CreateHeader(h)
			if err != nil {
				return err
			}
			if n.IsDir {
				continue
			}
			f, err := s.OpenBlob(n)
			if err != nil {
				return err
			}
			_, err = io.Copy(fw, f)
			f.Close()
			if err != nil {
				return err
			}
		}
	}
	return zw.Close()
}

const (
	thumbEdge = 512
	// Limits on one decode, and only one runs at a time. Beyond them the image
	// gets an icon.
	thumbMaxPixels = 50_000_000
	thumbMaxBytes  = 256 << 20
)

// ThumbAffordable reports whether f is an image that fits the limits.
func ThumbAffordable(f io.ReadSeeker) bool {
	cfg, format, err := image.DecodeConfig(f)
	px := cfg.Width * cfg.Height
	return err == nil && px <= thumbMaxPixels && px*decodeCost(f, format, cfg.ColorModel) <= thumbMaxBytes
}

// decodeCost estimates the bytes image.Decode allocates per pixel. A small file
// can be very expensive: progressive JPEGs keep every coefficient in memory.
func decodeCost(f io.ReadSeeker, format string, m color.Model) int {
	switch format {
	case "gif":
		return 2
	case "webp":
		return 8
	case "png":
		n := 4
		switch m {
		case color.RGBA64Model, color.NRGBA64Model:
			n = 8
		}
		h := make([]byte, 29) // the last byte of IHDR is the interlace method
		f.Seek(0, io.SeekStart)
		if _, err := io.ReadFull(f, h); err != nil || h[28] != 0 {
			n *= 2
		}
		return n
	}
	planes, n := 3, 3
	switch m {
	case color.RGBAModel: // decoded as planes, then converted
		n = 7
	case color.CMYKModel:
		planes, n = 4, 8
	}
	if !baselineJPEG(f) {
		n += planes * 4 // 32-bit coefficients
	}
	return n
}

// baselineJPEG walks the segments up to the frame header. Anything unusual
// counts as not baseline.
func baselineJPEG(f io.ReadSeeker) bool {
	if _, err := f.Seek(2, io.SeekStart); err != nil {
		return false
	}
	for range 1000 {
		var h [4]byte
		if _, err := io.ReadFull(f, h[:]); err != nil || h[0] != 0xFF {
			return false
		}
		switch m := h[1]; {
		case m == 0xC0 || m == 0xC1:
			return true
		case m != 0xC4 && m <= 0xDA || m == 0xFF:
			return false
		}
		n := int64(binary.BigEndian.Uint16(h[2:]))
		if n < 2 {
			return false
		}
		if _, err := f.Seek(n-2, io.SeekCurrent); err != nil {
			return false
		}
	}
	return false
}

func HasThumb(mime string) bool {
	return mime == "image/jpeg" || mime == "image/png" || mime == "image/gif" || mime == "image/webp"
}

func (s *Service) thumbPath(blob string) string { return filepath.Join(s.dir, "thumbs", blob+".jpg") }

// Thumb returns the path of a cached JPEG preview, creating it if needed.
func (s *Service) Thumb(ctx context.Context, n *model.Node) (string, error) {
	if n.IsDir || !HasThumb(n.Mime) {
		return "", apierr.NoThumbnail
	}
	dst := s.thumbPath(n.BlobID)
	if _, err := os.Stat(dst); err == nil {
		return dst, nil
	}
	select {
	case s.thumbs <- struct{}{}: // bounds memory: one decode at a time
	case <-ctx.Done():
		return "", ctx.Err()
	}
	defer func() { <-s.thumbs }()
	if _, err := os.Stat(dst); err == nil {
		return dst, nil
	}
	f, err := s.OpenBlob(n)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if !ThumbAffordable(f) {
		return "", apierr.NoThumbnail
	}
	f.Seek(0, io.SeekStart)
	src, _, err := image.Decode(f)
	if err != nil {
		return "", apierr.NoThumbnail
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if m := max(w, h); m > thumbEdge {
		w, h = max(1, w*thumbEdge/m), max(1, h*thumbEdge/m)
	}
	small := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(small, small.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.ApproxBiLinear.Scale(small, small.Bounds(), src, b, draw.Over, nil)
	head := make([]byte, 64<<10)
	f.Seek(0, io.SeekStart)
	k, _ := io.ReadFull(f, head)
	small = orient(small, exifOrientation(head[:k]))

	tmp, err := os.CreateTemp(filepath.Dir(dst), "tmp-*")
	if err != nil {
		return "", err
	}
	err = jpeg.Encode(tmp, small, &jpeg.Options{Quality: 82})
	tmp.Close()
	if err == nil {
		err = os.Rename(tmp.Name(), dst)
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return dst, err
}

// exifOrientation reads tag 0x0112 from a JPEG header; phones rely on it
// instead of rotating the pixels. Returns 1 (upright) if absent.
func exifOrientation(b []byte) int {
	i := bytes.Index(b, []byte("Exif\x00\x00"))
	if !bytes.HasPrefix(b, []byte{0xFF, 0xD8}) || i < 0 || len(b) < i+14 {
		return 1
	}
	t := b[i+6:]
	var bo binary.ByteOrder = binary.LittleEndian
	if t[0] == 'M' {
		bo = binary.BigEndian
	}
	off := int(bo.Uint32(t[4:]))
	if off < 8 || off+2 > len(t) {
		return 1
	}
	for k := range int(bo.Uint16(t[off:])) {
		e := off + 2 + k*12
		if e+12 > len(t) {
			break
		}
		if bo.Uint16(t[e:]) == 0x0112 {
			if v := int(bo.Uint16(t[e+8:])); v >= 1 && v <= 8 {
				return v
			}
		}
	}
	return 1
}

func orient(m *image.RGBA, o int) *image.RGBA {
	if o == 1 {
		return m
	}
	w, h := m.Rect.Dx(), m.Rect.Dy()
	ow, oh := w, h
	if o >= 5 {
		ow, oh = h, w
	}
	out := image.NewRGBA(image.Rect(0, 0, ow, oh))
	for y := range oh {
		for x := range ow {
			var sx, sy int
			switch o {
			case 2:
				sx, sy = w-1-x, y
			case 3:
				sx, sy = w-1-x, h-1-y
			case 4:
				sx, sy = x, h-1-y
			case 5:
				sx, sy = y, x
			case 6:
				sx, sy = y, h-1-x
			case 7:
				sx, sy = w-1-y, h-1-x
			case 8:
				sx, sy = w-1-y, x
			}
			out.SetRGBA(x, y, m.RGBAAt(sx, sy))
		}
	}
	return out
}
