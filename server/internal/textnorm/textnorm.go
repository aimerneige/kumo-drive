// Package textnorm makes file names behave across languages and platforms.
package textnorm

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"kumo/internal/apierr"
)

const MaxNameRunes = 255

// Name validates a file name and returns it in NFC. macOS sends decomposed
// kana ("か" + dakuten), which would otherwise differ from the same name typed
// on Windows or Linux.
func Name(s string) (string, error) {
	if !utf8.ValidString(s) {
		return "", apierr.NameInvalid
	}
	s = strings.TrimSpace(norm.NFC.String(s))
	if s == "" || s == "." || s == ".." || strings.ContainsAny(s, `/\`) {
		return "", apierr.NameInvalid
	}
	for _, r := range s {
		// Bidi overrides can disguise an extension ("exe.txt" vs "txt.exe").
		if unicode.IsControl(r) || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) {
			return "", apierr.NameInvalid
		}
	}
	if utf8.RuneCountInString(s) > MaxNameRunes {
		return "", apierr.NameTooLong.With(apierr.Params{"max": MaxNameRunes})
	}
	return s, nil
}

// Fold produces a search key: compatibility-normalised (full-width "Ａ" = "A",
// half-width "ｶ" = "カ"), case-folded, and with katakana mapped to hiragana so
// either script finds the other.
func Fold(s string) string {
	s = cases.Fold().String(norm.NFKC.String(s))
	return strings.Map(func(r rune) rune {
		if r >= 'ァ' && r <= 'ヶ' {
			return r - ('ァ' - 'ぁ')
		}
		return r
	}, s)
}

// SplitExt splits "a.tar.gz" into "a.tar", ".gz"; dotfiles have no extension.
func SplitExt(name string) (base, ext string) {
	if i := strings.LastIndexByte(name, '.'); i > 0 {
		return name[:i], name[i:]
	}
	return name, ""
}
