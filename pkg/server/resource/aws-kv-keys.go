package resource

import (
	"errors"
	"strings"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/cloudfrontkeyvaluestore"
	"github.com/aws/aws-sdk-go-v2/service/cloudfrontkeyvaluestore/types"
)

type KvKeys struct {
	*AwsResource
}

type KvKeysInputs struct {
	Store     string            `json:"store"`
	Entries   map[string]string `json:"entries"`
	Purge     bool              `json:"purge"`
	Namespace string            `json:"namespace"`
}

type KvKeysOutputs struct {
	Store     string            `json:"store,omitempty"`
	Entries   map[string]string `json:"entries,omitempty"`
	Purge     bool              `json:"purge,omitempty"`
	Namespace string            `json:"namespace,omitempty"`
}

func (r *KvKeys) Create(input *KvKeysInputs, output *CreateResult[KvKeysOutputs]) error {
	cfg, err := r.config()
	if err != nil {
		return err
	}
	client := cloudfrontkeyvaluestore.NewFromConfig(cfg)

	if err := r.upload(client, input.Store, input.Namespace, input.Entries, nil); err != nil {
		return err
	}

	*output = CreateResult[KvKeysOutputs]{
		ID: "entries",
		Outs: KvKeysOutputs{
			Store:     input.Store,
			Entries:   input.Entries,
			Purge:     input.Purge,
			Namespace: input.Namespace,
		},
	}
	return nil
}

func (r *KvKeys) Update(input *UpdateInput[KvKeysInputs, KvKeysOutputs], output *UpdateResult[KvKeysOutputs]) error {
	cfg, err := r.config()
	if err != nil {
		return err
	}
	client := cloudfrontkeyvaluestore.NewFromConfig(cfg)

	oldEntries := input.Olds.Entries
	if input.News.Store != input.Olds.Store {
		oldEntries = nil
	}

	if err := r.upload(client, input.News.Store, input.News.Namespace, input.News.Entries, oldEntries); err != nil {
		return err
	}

	if input.News.Purge {
		if err := r.purge(client, input.News.Store, input.News.Namespace, input.News.Entries); err != nil {
			return err
		}
	}

	*output = UpdateResult[KvKeysOutputs]{
		Outs: KvKeysOutputs{
			Store:     input.News.Store,
			Entries:   input.News.Entries,
			Purge:     input.News.Purge,
			Namespace: input.News.Namespace,
		},
	}
	return nil
}

func (r *KvKeys) Delete(input *DeleteInput[KvKeysOutputs], output *int) error {
	if input.Outs.Store == "" {
		return nil
	}

	cfg, err := r.config()
	if err != nil {
		return err
	}
	client := cloudfrontkeyvaluestore.NewFromConfig(cfg)

	return r.purge(client, input.Outs.Store, input.Outs.Namespace, nil)
}

func (r *KvKeys) upload(client *cloudfrontkeyvaluestore.Client, store string, namespace string, entries map[string]string, oldEntries map[string]string) error {
	if len(entries) == 0 {
		return nil
	}

	// Identify keys that need to be updated (new keys or changed values)
	var keysToUpdate []struct {
		key   string
		value string
	}
	for k, v := range entries {
		oldValue, exists := oldEntries[k]
		if !exists || oldValue != v {
			keysToUpdate = append(keysToUpdate, struct {
				key   string
				value string
			}{k, v})
		}
	}

	// If no keys need updating, return early
	if len(keysToUpdate) == 0 {
		return nil
	}

	// Prepare put items
	putItems := make([]types.PutKeyRequestListItem, 0, len(keysToUpdate))
	for _, kv := range keysToUpdate {
		putItems = append(putItems, types.PutKeyRequestListItem{
			Key:   aws.String(namespace + ":" + kv.key),
			Value: aws.String(kv.value),
		})
	}

	return r.updateKeys(client, store, putItems, nil)
}

// purge deletes the keys under namespace that aren't in entries. The listing
// runs without the store's lock: only this resource writes keys under its
// namespace, so no other writer of the process can add one in between. The
// deletes are written with the lock held (see updateKeys).
func (r *KvKeys) purge(client *cloudfrontkeyvaluestore.Client, store string, namespace string, entries map[string]string) error {
	// Collect all keys under the namespace that are not in entries
	var keysToDelete []string
	var nextToken *string = nil

	// Use pagination to get all keys
	for {
		listResp, err := client.ListKeys(r.context, &cloudfrontkeyvaluestore.ListKeysInput{
			KvsARN:    aws.String(store),
			NextToken: nextToken,
		})
		if err != nil {
			var notFoundErr *types.ResourceNotFoundException
			if errors.As(err, &notFoundErr) {
				return nil
			}
			return err
		}

		// Process keys from this page
		for _, item := range listResp.Items {
			// Check if the key has the namespace prefix
			if strings.HasPrefix(*item.Key, namespace+":") {
				// Extract the key without namespace prefix
				keyWithoutNamespace := strings.TrimPrefix(*item.Key, namespace+":")

				// Skip keys that exist in entries
				if entries != nil {
					if _, exists := entries[keyWithoutNamespace]; exists {
						continue
					}
				}

				keysToDelete = append(keysToDelete, *item.Key)
			}
		}

		// Check if there are more keys to retrieve
		if listResp.NextToken == nil {
			break
		}
		nextToken = listResp.NextToken
	}

	if len(keysToDelete) == 0 {
		return nil
	}

	// Prepare delete items
	deleteItems := make([]types.DeleteKeyRequestListItem, 0, len(keysToDelete))
	for _, key := range keysToDelete {
		deleteItems = append(deleteItems, types.DeleteKeyRequestListItem{
			Key: aws.String(key),
		})
	}

	return r.updateKeys(client, store, nil, deleteItems)
}

// updateKeys writes putItems and deleteItems to the store, 50 at a time, all
// batches with the store's lock held, each against the ETag that the previous
// batch's write returned. A batch that a writer from outside the process beats
// is tried again with a fresh ETag (see withKvStore), and the batches written
// before it are not written again.
func (r *KvKeys) updateKeys(client *cloudfrontkeyvaluestore.Client, store string, putItems []types.PutKeyRequestListItem, deleteItems []types.DeleteKeyRequestListItem) error {
	const batchSize = 50

	var etag *string
	return withKvStore(r.context, store, func() error {
		for len(putItems) > 0 || len(deleteItems) > 0 {
			if etag == nil {
				descResp, err := client.DescribeKeyValueStore(r.context, &cloudfrontkeyvaluestore.DescribeKeyValueStoreInput{
					KvsARN: aws.String(store),
				})
				if err != nil {
					return err
				}
				etag = descResp.ETag
			}

			// puts first, then deletes in whatever room the batch has left
			putBatch := putItems[:min(len(putItems), batchSize)]
			deleteBatch := deleteItems[:min(len(deleteItems), batchSize-len(putBatch))]
			input := &cloudfrontkeyvaluestore.UpdateKeysInput{
				KvsARN:  aws.String(store),
				IfMatch: etag,
			}
			if len(putBatch) > 0 {
				input.Puts = putBatch
			}
			if len(deleteBatch) > 0 {
				input.Deletes = deleteBatch
			}
			resp, err := client.UpdateKeys(r.context, input)
			if err != nil {
				// the next attempt needs the store's current ETag
				etag = nil
				return err
			}
			etag = resp.ETag
			putItems = putItems[len(putBatch):]
			deleteItems = deleteItems[len(deleteBatch):]
		}
		return nil
	})
}
