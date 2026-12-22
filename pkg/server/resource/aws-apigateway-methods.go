package resource

import (
	"fmt"
	"log/slog"
	"sort"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/apigateway"
)

// ApiGatewayMethods lists the methods a REST API has on AWS right now, with
// the path and the ID of the resource each one is on.
//
// The ApiGatewayV1 component calls it over the RPC, as
// Aws.ApiGatewayMethods.List, while the program runs, to find the methods the
// API has that the program no longer makes. A route removed from the program
// is deleted at the end of the deploy, after the new deployment was taken
// with the route still in it, so the stage keeps answering for it. The
// component then makes the next deploy take a new deployment.
//
// It only reads: one GetResources call per 500 resources, with the methods
// embedded. It runs with the stage's AWS credentials, in the API's region.
// When it can't list them, as for an API in another account or credentials
// without apigateway:GET, it says why in its result, which the component shows
// the user; the deploy goes on as it did before.
type ApiGatewayMethods struct {
	*AwsResource
}

type ApiGatewayMethodsInputs struct {
	RestApiId string `json:"restApiId"`
	Region    string `json:"region"`
}

type ApiGatewayMethod struct {
	ResourceId string `json:"resourceId"`
	Path       string `json:"path"`
	HttpMethod string `json:"httpMethod"`
}

type ApiGatewayMethodsOutputs struct {
	// Methods are the API's methods, by path and then HTTP method
	Methods []ApiGatewayMethod `json:"methods"`
	// Warning says why the methods couldn't be listed. Methods is empty then.
	Warning string `json:"warning,omitempty"`
}

// apiGatewayResourcesPage is how many resources one GetResources call asks
// for, the most API Gateway gives
var apiGatewayResourcesPage int32 = 500

func (r *ApiGatewayMethods) List(input *ApiGatewayMethodsInputs, output *ApiGatewayMethodsOutputs) error {
	methods, err := r.list(input)
	if err != nil {
		slog.Warn("couldn't list the rest api's methods", "restApi", input.RestApiId, "err", err)
		*output = ApiGatewayMethodsOutputs{
			Methods: []ApiGatewayMethod{},
			Warning: fmt.Sprintf("Couldn't list the methods of REST API %s with the stage's AWS credentials in %s: %v", input.RestApiId, input.Region, err),
		}
		return nil
	}
	*output = ApiGatewayMethodsOutputs{Methods: methods}
	return nil
}

func (r *ApiGatewayMethods) list(input *ApiGatewayMethodsInputs) ([]ApiGatewayMethod, error) {
	if input.RestApiId == "" {
		return nil, fmt.Errorf("no REST API ID")
	}
	cfg, err := r.config()
	if err != nil {
		return nil, err
	}
	if input.Region != "" {
		cfg.Region = input.Region
	}
	client := apigateway.NewFromConfig(cfg)

	// Paged by hand: the SDK's paginator takes the client as an interface,
	// which keeps every API Gateway operation in the binary
	methods := []ApiGatewayMethod{}
	var position *string
	for {
		out, err := client.GetResources(r.context, &apigateway.GetResourcesInput{
			RestApiId: aws.String(input.RestApiId),
			Embed:     []string{"methods"},
			Limit:     aws.Int32(apiGatewayResourcesPage),
			Position:  position,
		})
		if err != nil {
			return nil, err
		}
		for _, resource := range out.Items {
			for httpMethod := range resource.ResourceMethods {
				methods = append(methods, ApiGatewayMethod{
					ResourceId: aws.ToString(resource.Id),
					Path:       aws.ToString(resource.Path),
					HttpMethod: httpMethod,
				})
			}
		}
		if aws.ToString(out.Position) == "" || len(out.Items) == 0 {
			break
		}
		position = out.Position
	}
	sort.Slice(methods, func(i, j int) bool {
		if methods[i].Path != methods[j].Path {
			return methods[i].Path < methods[j].Path
		}
		return methods[i].HttpMethod < methods[j].HttpMethod
	})
	return methods, nil
}
