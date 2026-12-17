package global

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// The cache folder is SST's folder in the user's cache folder
func TestCacheDir(t *testing.T) {
	cache, err := os.UserCacheDir()
	if err != nil {
		t.Skipf("no cache folder here: %v", err)
	}
	if want := filepath.Join(cache, "sst"); CacheDir() != want {
		t.Fatalf("CacheDir() is %s, want %s", CacheDir(), want)
	}
	if info, err := os.Stat(CacheDir()); err != nil || !info.IsDir() {
		t.Fatalf("%s isn't a folder: %v", CacheDir(), err)
	}
}

// Where the OS gives no cache folder but a config folder, SST starts, and
// Pulumi's home is the config folder, as it was before the cache folder.
// The variables are read when the package loads, so a child process checks.
func TestCacheDirWithoutOne(t *testing.T) {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		t.Skip("XDG_CACHE_HOME is read on Linux and the other Unix systems")
	}
	if os.Getenv("SST_TEST_CACHE_CHILD") != "" {
		if CacheDir() != ConfigDir() {
			t.Fatalf("CacheDir() is %s, want the config folder %s", CacheDir(), ConfigDir())
		}
		return
	}
	config := t.TempDir()
	for name, env := range map[string][]string{
		"a relative XDG_CACHE_HOME": {"XDG_CACHE_HOME=relative/cache", "HOME=" + t.TempDir()},
		"no HOME":                   {"XDG_CACHE_HOME=", "HOME="},
	} {
		cmd := exec.Command(os.Args[0], "-test.run=^TestCacheDirWithoutOne$", "-test.count=1", "-test.v")
		cmd.Env = append(os.Environ(), "SST_TEST_CACHE_CHILD=1", "XDG_CONFIG_HOME="+config)
		cmd.Env = append(cmd.Env, env...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Errorf("with %s: %v\n%s", name, err, out)
		}
	}
	if _, err := os.Stat(filepath.Join("relative", "cache")); err == nil {
		t.Errorf("a folder was made at the relative path")
	}
}
