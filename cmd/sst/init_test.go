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
		// specs with no plain leading version
		{"latest, both files", map[string]string{"app.config.ts": appConfig, "vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"latest"}}`}, true},
		{"workspace range, both files", map[string]string{"app.config.ts": appConfig, "vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"workspace:^2.2.5"}}`}, true},
		{"workspace star", map[string]string{"vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"workspace:*"}}`}, true},
		{"a range up to 3", map[string]string{"vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":">=1.5 <3"}}`}, true},
		{"either major", map[string]string{"vite.config.ts": viteConfig, "package.json": `{"dependencies":{"@solidjs/start":"^1 || ^2"}}`}, true},
		{"a range below 2", map[string]string{"app.config.ts": appConfig, "package.json": `{"dependencies":{"@solidjs/start":">=1.0.0 <2.0.0"}}`}, false},
		// no package.json: a vite.config means SolidStart 2, as for the component
		{"vite.config, no package.json", map[string]string{"vite.config.ts": viteConfig}, true},
		{"both files, no package.json", map[string]string{"app.config.ts": appConfig, "vite.config.ts": viteConfig}, true},
		{"app.config, no package.json", map[string]string{"app.config.ts": appConfig}, false},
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
