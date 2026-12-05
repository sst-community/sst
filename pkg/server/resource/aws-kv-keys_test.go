package resource

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"
)

// TestKvKeysDelete pins KvKeys.Delete, which a site attached to a shared
// Router uses: with the store there only the site's namespace goes, and a
// store that is gone, which ListKeys answers with ResourceNotFoundException
// even right after the delete, counts as nothing to delete. Any other error
// still fails.
func TestKvKeysDelete(t *testing.T) {
	notFound := fakeErr{http.StatusNotFound, "ResourceNotFoundException"}
	denied := fakeErr{http.StatusForbidden, "AccessDeniedException"}
	cases := []struct {
		name     string
		listFail *fakeErr
		want     map[string]string
		wantErr  string
	}{
		{"store there", nil, map[string]string{"other:/index.html": "b"}, ""},
		{"store gone", &notFound, map[string]string{"site:/index.html": "a", "other:/index.html": "b"}, ""},
		{"other error", &denied, nil, "AccessDeniedException"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, f := newFakeKvRoutes(t, nil)
			f.keys = map[string]string{"site:/index.html": "a", "other:/index.html": "b"}
			if tc.listFail != nil {
				f.listFail = map[string]fakeErr{goneStore: *tc.listFail}
			}
			keys := &KvKeys{r.AwsResource}
			var out int
			err := keys.Delete(&DeleteInput[KvKeysOutputs]{ID: "entries", Outs: KvKeysOutputs{Store: goneStore, Namespace: "site"}}, &out)
			if tc.wantErr != "" {
				require.ErrorContains(t, err, tc.wantErr)
				return
			}
			require.NoError(t, err)
			require.Equal(t, tc.want, f.keys)
		})
	}
}
