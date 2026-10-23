// Node half of the turn-beep plugin.
//
// Pure UI plugin: this exists only so the package appears in the host Loader,
// which is what lets `dsh-client-modules` discover the browser bundle through
// the `dsh.client` declaration. There is no host behaviour and no server
// route: the chime is scheduled entirely in the browser.
export function apply() {}
