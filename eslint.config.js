import { defineConfig } from "eslint/config";
import rg from "eslint-config-reverentgeek";

export default defineConfig( [
	{
		extends: [ rg.configs["node-esm"] ]
	},
	{
		// The chat panel runs in the browser
		files: [ "widget/**/*.js" ],
		extends: [ rg.configs.browser ],
		rules: {
			"n/no-unsupported-features/node-builtins": "off"
		}
	}
] );
