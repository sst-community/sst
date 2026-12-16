package deployer

import (
	"context"
	"log/slog"
	"reflect"
	"slices"
	"sync"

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
	events := bus.Subscribe(ctx, &watcher.FilesChangedEvent{}, &DeployRequestedEvent{}, &project.BuildSuccessEvent{})
	return loop(ctx, log, p, server, policyPath, events)
}

// loop deploys when asked to, or when a file the config reads changes. A
// deploy reads the files as they are when it starts, so it covers every change
// made before it: a request waits in one slot rather than a queue, and the
// changes reported while a deploy runs give one more deploy, not one each.
func loop(ctx context.Context, log *slog.Logger, p project.Program, server *server.Server, policyPath string, events <-chan interface{}) error {
	requested := make(chan struct{}, 1)
	var mu sync.Mutex
	lastBuildHash := ""

	// The events are read as they come, deploy or not, so the files a build
	// reads are watched as soon as it reports them
	go func() {
		watchedFiles := make(map[string]bool)
		for {
			select {
			case <-ctx.Done():
				return
			case evt := <-events:
				switch evt := evt.(type) {
				case *project.BuildSuccessEvent:
					log.Info("build hash", "hash", evt.Hash)
					mu.Lock()
					lastBuildHash = evt.Hash
					mu.Unlock()
					for _, file := range evt.Files {
						watchedFiles[file] = true
					}
					continue
				case *watcher.FilesChangedEvent:
					if !deploys(evt, watchedFiles) {
						continue
					}
				case *DeployRequestedEvent:
				default:
					continue
				}
				select {
				case requested <- struct{}{}:
				default:
				}
			}
		}
	}()

	for {
		log.Info("waiting for trigger")
		select {
		case <-ctx.Done():
			return nil
		case <-requested:
		}
		mu.Lock()
		hash := lastBuildHash
		mu.Unlock()
		log.Info("deploying")
		err := p.Run(ctx, &project.StackInput{
			Command:    "deploy",
			Dev:        true,
			Server:     server.URL(),
			SkipHash:   hash,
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
