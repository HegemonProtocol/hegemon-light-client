// The worker just opens or focuses the extension's own tab. Synchronization
// lives in the page, so suspending this MV3 worker cannot interrupt it.
import { openPage } from "./tabs.js";
self.openDashboard = () => openPage("index.html");
chrome.action.onClicked.addListener(self.openDashboard);
