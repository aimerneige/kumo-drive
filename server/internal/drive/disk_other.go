//go:build !unix

package drive

func DiskSpace(string) (free, total uint64) { return 0, 0 }
