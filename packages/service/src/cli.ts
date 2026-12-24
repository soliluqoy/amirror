import { LocalVcrService } from "./index.js";

const service = new LocalVcrService();

service
  .start()
  .then((info) => {
    console.log(JSON.stringify({ event: "vcr_service_started", ...info }));
  })
  .catch((err) => {
    console.error("Failed to start VCR local service:", err);
    process.exit(1);
  });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await service.stop();
    process.exit(0);
  });
}
