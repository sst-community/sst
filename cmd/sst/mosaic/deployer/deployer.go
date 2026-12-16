package deployer

import (
	"context"
	"log/slog"
	"reflect"
	"slices"

	"github.com/sst/sst/v3/cmd/sst/mosaic/errors"
	"github.com/sst/sst/v3/cmd/sst/mosaic/watcher"
	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/bus"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/server"
)

type DeployRequestedEvent struct{}
type DeployFailedEvent struct {
	Error string
}

func Start(ctx context.Context, p project.Program, server *server.Server, policyPath string) error {
	log := slog.Default().With("service", "deployer")
	log.Info("starting")
	defer log.Info("done")
	watchedFiles := make(map[string]bool)
	events := bus.Subscribe(ctx, &watcher.FilesChangedEvent{}, &DeployRequestedEvent{}, &project.BuildSuccessEvent{})
	lastBuildHash := ""
	for {
		log.Info("waiting for trigger")
		select {
		case <-ctx.Done():
			return nil
		case evt := <-events:
			switch evt := evt.(type) {
			case *project.BuildSuccessEvent:
				lastBuildHash = evt.Hash
				log.Info("build hash", "hash", lastBuildHash)
				for _, file := range evt.Files {
					watchedFiles[file] = true
				}
				continue
			case *watcher.FilesChangedEvent, *DeployRequestedEvent:
				if deploys(evt, watchedFiles) {
					log.Info("deploying")
					err := p.Run(ctx, &project.StackInput{
						Command:    "deploy",
						Dev:        true,
						Server:     server.URL(),
						SkipHash:   lastBuildHash,
						PolicyPath: policyPath,
					})
					if err != nil {
						log.Error("stack deploy error", "error", err)
						transformed := errors.Transform(err)
						if _, ok := transformed.(*util.ReadableError); ok && transformed.Error() != "" {
							bus.Publish(&DeployFailedEvent{Error: transformed.Error()})
						}
					}
				}
			}
			continue
		}
	}
}

// deploys tells whether an event starts a deploy: a request does, and so do
// changes that include a file the config reads, however many files they list.
func deploys(evt interface{}, watchedFiles map[string]bool) bool {
	changed, ok := evt.(*watcher.FilesChangedEvent)
	return !ok || slices.ContainsFunc(changed.Paths, func(path string) bool { return watchedFiles[path] })
}

func publishFields(v interface{}) {
	val := reflect.ValueOf(v)

	if val.Kind() == reflect.Ptr {
		val = val.Elem()
	}

	if val.Kind() != reflect.Struct {
		bus.Publish(v)
		return
	}

	for i := range val.NumField() {
		field := val.Field(i)
		switch field.Kind() {
		case reflect.Struct:
			publishFields(field.Interface())
		case reflect.Ptr, reflect.Interface, reflect.Slice, reflect.Map, reflect.Chan, reflect.Func:
			if !field.IsNil() {
				bus.Publish(field.Interface())
			}
		default:
			// bus.Publish(field.Interface())
		}
	}
}
