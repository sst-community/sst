import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	FIXTURE_VALUE: { schema: (input) => input ?? 'unset' }
});
