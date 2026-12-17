package global

import (
	"os"
	"path/filepath"

	"github.com/pulumi/pulumi/sdk/v3"
	"github.com/pulumi/pulumi/sdk/v3/go/common/version"
	"github.com/sst/sst/v3/pkg/flag"
)

var PULUMI_VERSION = "v" + sdk.Version.String()

func init() {
	// Pulumi's code stamps what it writes, such as a state's manifest, with
	// the version of the Pulumi CLI it is built into, which Pulumi's build sets
	// at link time. Built into SST, it gets the version of the Pulumi SST
	// runs, unless a build set one.
	if version.Version == "" {
		version.Version = PULUMI_VERSION
	}
}

var BUN_VERSION = func() string {
	if flag.SST_BUN_VERSION != "" {
		return flag.SST_BUN_VERSION
	}
	return "1.4.2"
}()

const UV_VERSION = "0.3.2"

var configDir = (func() string {
	home, err := os.UserConfigDir()
	if err != nil {
		panic(err)
	}
	result := filepath.Join(home, "sst")
	os.MkdirAll(result, 0755)
	os.MkdirAll(filepath.Join(result, "bin"), 0755)
	return result
}())

// cacheDir is SST's folder in the user's cache folder: $XDG_CACHE_HOME or
// ~/.cache on Linux, ~/Library/Caches on macOS, %LocalAppData% on Windows.
// It is Pulumi's home, where its plugins go. Where there is no cache folder
// to use (no $HOME and no $XDG_CACHE_HOME, say, or a relative one), it is the
// config folder, Pulumi's home before.
var cacheDir = (func() string {
	cache, err := os.UserCacheDir()
	if err != nil {
		return configDir
	}
	result := filepath.Join(cache, "sst")
	if err := os.MkdirAll(result, 0755); err != nil {
		return configDir
	}
	return result
}())

func ConfigDir() string {
	return configDir
}

// CacheDir is where SST keeps what it can download again: Pulumi's home, with
// its plugins (PULUMI_HOME).
func CacheDir() string {
	return cacheDir
}

func BinPath() string {
	return filepath.Join(configDir, "bin")
}

// CertPath is where `sst cert` keeps the certificate that sst dev serves the
// SST Console's local connection over TLS with.
func CertPath() string {
	return filepath.Join(configDir, "cert")
}
