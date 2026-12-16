package runtime

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestWithValues(t *testing.T) {
	local := map[string]string{"PATH": "/local/bin", "HOME": "/local/home"}
	lookup := func(name string) (string, bool) {
		value, ok := local[name]
		return value, ok
	}
	for _, c := range []struct {
		name    string
		env     []string
		anyCase bool
		want    []string
	}{
		{"neither set", []string{"A=1"}, false, []string{"A=1", "PATH=/local/bin", "HOME=/local/home"}},
		{"PATH set", []string{"PATH=/opt/bin"}, false, []string{"PATH=/opt/bin", "HOME=/local/home"}},
		{"a name that starts the same", []string{"PATHEXT=.EXE", "HOMEDRIVE=C:"}, false, []string{"PATHEXT=.EXE", "HOMEDRIVE=C:", "PATH=/local/bin", "HOME=/local/home"}},
		{"Windows, Path set", []string{"Path=C:\\Windows"}, true, []string{"Path=C:\\Windows", "HOME=/local/home"}},
		{"Linux, Path is another name", []string{"Path=/x"}, false, []string{"Path=/x", "PATH=/local/bin", "HOME=/local/home"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			assert.Equal(t, c.want, withValues(c.env, lookup, c.anyCase, "PATH", "HOME"))
		})
	}

	t.Run("not set here", func(t *testing.T) {
		none := func(string) (string, bool) { return "", false }
		assert.Equal(t, []string{"A=1"}, withValues([]string{"A=1"}, none, false, "PATH", "HOME"))
	})
}
