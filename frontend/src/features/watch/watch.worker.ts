import { watchSession } from "./watchSession";
import type { WatchCommand } from "../../api/watch";

const command = watchSession(reply => self.postMessage(reply), self.location);
self.onmessage = (event: MessageEvent<WatchCommand>) => command(event.data);
