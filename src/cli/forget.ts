// Manual trigger for the forget pass: archive low-value memories + auto-supersede contradictions.
import { forget } from "../core/forget.js";

forget()
  .then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  })
  .catch((e) => {
    console.error("forget failed:", (e as Error).message);
    process.exit(1);
  });
