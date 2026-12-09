import { sstResource, takeover } from "../../takeover";
import { WebFunction } from "../web-function";

// The map says the 4.x form has this 5.0 form, so a stage switches it with
// `sst migrate`, and a new stage refuses the 4.x one.
//
// Every other part has the name and the place it had in 4.x: the code's zip
// and the bucket's versioning keep theirs with `named()`. In `sst dev`, the
// 4.x one created a component for the pane `sst dev` shows, which SST 5's
// reports in place of it: a move drops it, and there's nothing in the cloud
// behind it.
takeover(WebFunction, {
  moved: {
    // The managed policy of a group in `linkPermissions.managed` (#312), and
    // what attaches it to the role, were named after the group between
    // "Link" and "Policy"
    linkPolicy: (_, { name, id }) => ({ name: `${name}Link${id}Policy` }),
    linkPolicyAttachment: (_, { name, id }) => ({
      name: `${name}Link${id}PolicyAttachment`,
    }),
  },
  // Its route's entry in a router's key-value store and its route in the
  // router's list, with `router` (#306), were SST's own dynamic resources
  released: {
    routeKey: (_, { name }) =>
      sstResource("aws.KvKeys", { name: `${name}RouteKey` }),
    routesUpdate: (_, { name }) =>
      sstResource("aws.KvRoutesUpdate", { name: `${name}RoutesUpdate` }),
  },
});
