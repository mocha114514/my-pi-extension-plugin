// Preserve the Responses-only API for the WS and hosted-tools plugins. The
// runtime dispatcher is shared so media projection always runs after both.
export {
    installResponsesLayer as installResponsesOverlay,
    type Installation,
} from "../shared/request-overlay.ts";
