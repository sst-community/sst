package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSolidStartTemplate(t *testing.T) {
	appConfig := `import { defineConfig } from "@solidjs/start/config";` + "\n"
	viteConfig := `import { solidStart } from "@solidjs/start/config";` + "\n"
	for _, c := range []struct {
		name  string
		files map[string]string
		want  bool
	}{
		{"SolidStart 2", map[string]string{"vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"^2.2.5"}}`}, true},
		{"SolidStart 1", map[string]string{"app.config.ts": appConfig, "package.json": `{"dependencies":{"@solidjs/start":"^1.5.1"}}`}, false},
		// mid-migration, with both files: package.json says which
		{"both files, on 2", map[string]string{"app.config.ts": appConfig, "vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"2.2.5"}}`}, true},
		{"both files, on 1", map[string]string{"app.config.ts": appConfig, "vite.config.ts": viteConfig, "package.json": `{"devDependencies":{"@solidjs/start":"~1.1.0"}}`}, false},
		// no version to read
		{"vite.config, no version", map[string]string{"vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"workspace:*"}}`}, true},
		{"app.config, no version", map[string]string{"app.config.ts": appConfig}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			var hints []string
			for name, content := range c.files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
					t.Fatal(err)
				}
				hints = append(hints, name)
			}
			t.Chdir(dir)
			if got := solidStart2(hints); got != c.want {
				t.Errorf("solidStart2 = %v, want %v", got, c.want)
			}
		})
	}
}
