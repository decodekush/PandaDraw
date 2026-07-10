import { HTTP_PORT } from "@repo/backend-common/config";
import { createHttpApp } from "./app";

const app = createHttpApp();

app.listen(HTTP_PORT, () => {
  console.log(`PandaDraw HTTP backend listening on http://localhost:${HTTP_PORT}`);
});
