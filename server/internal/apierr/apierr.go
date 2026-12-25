// Package apierr defines every error the API can return.
//
// The server never sends human-readable text: it sends a stable code plus
// parameters, and the client renders it in the reader's language. Each code
// here must have an entry in web/src/i18n/locales/*/errors.json, which
// `npm run i18n` verifies by scanning this file.
package apierr

type Params = map[string]any

type Error struct {
	Status int    `json:"-"`
	Code   string `json:"code"`
	Params Params `json:"params,omitempty"`
}

func (e *Error) Error() string { return e.Code }

// Is matches on code, so errors.Is works after With.
func (e *Error) Is(t error) bool {
	o, ok := t.(*Error)
	return ok && o.Code == e.Code
}

func (e *Error) With(p Params) *Error { return &Error{e.Status, e.Code, p} }

func def(status int, code string) *Error { return &Error{Status: status, Code: code} }

var (
	Internal            = def(500, "internal")
	BadRequest          = def(400, "bad_request")
	Unauthorized        = def(401, "unauthorized")
	Forbidden           = def(403, "forbidden")
	CrossOrigin         = def(403, "cross_origin")
	NotFound            = def(404, "not_found")
	InvalidCredentials  = def(401, "invalid_credentials")
	AccountDisabled     = def(403, "account_disabled")
	TooManyAttempts     = def(429, "too_many_attempts")
	AlreadySetup        = def(409, "already_setup")
	SetupCodeInvalid    = def(403, "setup_code_invalid")
	RegistrationClosed  = def(403, "registration_closed")
	UsernameInvalid     = def(400, "username_invalid")
	UsernameTaken       = def(409, "username_taken")
	PasswordTooShort    = def(400, "password_too_short")
	PasswordTooLong     = def(400, "password_too_long")
	PasswordWrong       = def(400, "password_wrong")
	PasswordViaSettings = def(409, "password_via_settings")
	CannotEditSelf      = def(409, "cannot_edit_self")
	NameInvalid         = def(400, "name_invalid")
	NameTooLong         = def(400, "name_too_long")
	NameConflict        = def(409, "name_conflict")
	NotAFolder          = def(400, "not_a_folder")
	InTrash             = def(409, "in_trash")
	MoveIntoSelf        = def(409, "move_into_self")
	MoveAcrossOwners    = def(409, "move_across_owners")
	FolderTooDeep       = def(409, "folder_too_deep")
	TooManyItems        = def(413, "too_many_items")
	CopyTooLarge        = def(413, "copy_too_large")
	QuotaExceeded       = def(413, "quota_exceeded")
	FileTooLarge        = def(413, "file_too_large")
	OffsetMismatch      = def(409, "offset_mismatch")
	ShareWithOwner      = def(400, "share_with_owner")
	LinksDisabled       = def(403, "links_disabled")
	LinkUnavailable     = def(404, "link_unavailable")
	LinkPassword        = def(401, "link_password_required")
	LinkPasswordWrong   = def(403, "link_password_wrong")
	NoThumbnail         = def(404, "no_thumbnail")
	SettingInvalid      = def(400, "setting_invalid")
)
