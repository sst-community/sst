package resource

import (
	"net/http"
	"reflect"
	"strings"
	"testing"
)

// fakeApiGateway is an API Gateway API that answers GetResources from pages
// of resources, each a path and its methods, keyed by the position that
// leads to them ("" for the first). It keeps the calls it got.
type fakeApiGateway struct {
	pages  map[string]string
	next   map[string]string
	status int
	calls  []string
}

func (f *fakeApiGateway) serve(t *testing.T) *AwsResource {
	t.Helper()
	r, _ := fakeAws(t, func(r *http.Request, body string) (int, string) {
		f.calls = append(f.calls, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		if f.status != 0 {
			return f.status, `{"message":"User is not authorized to access this resource"}`
		}
		if r.Method != "GET" || r.URL.Path != "/restapis/api1/resources" {
			t.Errorf("unexpected call %s %s", r.Method, r.URL.Path)
			return 400, ""
		}
		position := r.URL.Query().Get("position")
		answer := `{"item":[` + f.pages[position] + `]`
		if next := f.next[position]; next != "" {
			answer += `,"position":"` + next + `"`
		}
		return 200, answer + `}`
	})
	return r
}

// List, with the real API Gateway client against a fake API Gateway API: the
// calls it makes and the methods it gives back
func TestApiGatewayMethodsList(t *testing.T) {
	cases := []struct {
		name      string
		fake      fakeApiGateway
		want      []ApiGatewayMethod
		wantCalls []string
		wantWarn  string
	}{
		{
			name: "one page: every method, with its resource, sorted by path and method",
			fake: fakeApiGateway{pages: map[string]string{
				"": `{"id":"root","path":"/"},` +
					`{"id":"rb","path":"/b","resourceMethods":{"OPTIONS":{"httpMethod":"OPTIONS"},"GET":{"httpMethod":"GET"}}},` +
					`{"id":"ra","path":"/a","resourceMethods":{"GET":{"httpMethod":"GET"}}}`,
			}},
			want: []ApiGatewayMethod{
				{ResourceId: "ra", Path: "/a", HttpMethod: "GET"},
				{ResourceId: "rb", Path: "/b", HttpMethod: "GET"},
				{ResourceId: "rb", Path: "/b", HttpMethod: "OPTIONS"},
			},
			wantCalls: []string{"GET /restapis/api1/resources?embed=methods&limit=500"},
		},
		{
			name: "pages: followed to the last one",
			fake: fakeApiGateway{
				pages: map[string]string{
					"":   `{"id":"ra","path":"/a","resourceMethods":{"GET":{}}}`,
					"p2": `{"id":"rb","path":"/b","resourceMethods":{"POST":{}}}`,
				},
				next: map[string]string{"": "p2"},
			},
			want: []ApiGatewayMethod{
				{ResourceId: "ra", Path: "/a", HttpMethod: "GET"},
				{ResourceId: "rb", Path: "/b", HttpMethod: "POST"},
			},
			wantCalls: []string{
				"GET /restapis/api1/resources?embed=methods&limit=500",
				"GET /restapis/api1/resources?embed=methods&limit=500&position=p2",
			},
		},
		{
			name:      "an API with no methods: none",
			fake:      fakeApiGateway{pages: map[string]string{"": `{"id":"root","path":"/"}`}},
			want:      []ApiGatewayMethod{},
			wantCalls: []string{"GET /restapis/api1/resources?embed=methods&limit=500"},
		},
		{
			name:      "the methods can't be listed: none, with a warning",
			fake:      fakeApiGateway{status: 403},
			want:      []ApiGatewayMethod{},
			wantCalls: []string{"GET /restapis/api1/resources?embed=methods&limit=500"},
			wantWarn:  "Couldn't list the methods of REST API api1 with the stage's AWS credentials in us-east-2",
		},
		{
			name:      "the API isn't there: none, with a warning",
			fake:      fakeApiGateway{status: 404},
			want:      []ApiGatewayMethod{},
			wantCalls: []string{"GET /restapis/api1/resources?embed=methods&limit=500"},
			wantWarn:  "StatusCode: 404",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fake := c.fake
			lister := &ApiGatewayMethods{AwsResource: fake.serve(t)}
			var output ApiGatewayMethodsOutputs
			err := lister.List(&ApiGatewayMethodsInputs{RestApiId: "api1", Region: "us-east-2"}, &output)
			if err != nil {
				t.Fatalf("err = %v", err)
			}
			if !reflect.DeepEqual(output.Methods, c.want) {
				t.Errorf("methods = %v\nwant      %v", output.Methods, c.want)
			}
			if !reflect.DeepEqual(fake.calls, c.wantCalls) {
				t.Errorf("calls = %v\nwant    %v", fake.calls, c.wantCalls)
			}
			if !strings.Contains(output.Warning, c.wantWarn) || (c.wantWarn == "") != (output.Warning == "") {
				t.Errorf("warning = %q, want %q", output.Warning, c.wantWarn)
			}
		})
	}
}

// Without an API ID, nothing is called
func TestApiGatewayMethodsListNoApi(t *testing.T) {
	fake := fakeApiGateway{}
	lister := &ApiGatewayMethods{AwsResource: fake.serve(t)}
	var output ApiGatewayMethodsOutputs
	if err := lister.List(&ApiGatewayMethodsInputs{}, &output); err != nil {
		t.Fatalf("err = %v", err)
	}
	if len(fake.calls) != 0 || output.Warning == "" || len(output.Methods) != 0 {
		t.Errorf("calls = %v, output = %+v", fake.calls, output)
	}
}
