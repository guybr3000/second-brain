// Manually trigger a dreaming pass: `npm run dream`.
import { dream } from "../core/dream.js";
import { close } from "../core/db.js";

dream()
  .then((report) => {
    console.log("Dream complete:");
    console.log(JSON.stringify(report, null, 2));
  })
  .catch((err) => {
    console.error("Dream failed:", err.message);
    process.exitCode = 1;
  })
  .finally(close);
