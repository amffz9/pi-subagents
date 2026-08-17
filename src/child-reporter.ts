import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Reports child runtime metadata to the parent over the dedicated fd 3 pipe. */
export default function childReporter(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		try {
			fs.writeSync(
				3,
				`${JSON.stringify({
					type: "subagent-runtime",
					provider: ctx.model?.provider,
					model: ctx.model?.id,
					effort: ctx.thinkingLevel,
				})}\n`,
			);
		} catch {
			// The reporter is optional when the parent did not provide a metadata pipe.
		}
	});
}
