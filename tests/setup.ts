// Set env vars before any src/ module is loaded so nothing falls over on a
// missing ZWAVE_WS_URL in test files that import index-adjacent modules.
// Tests construct ZwaveClient instances explicitly with their own URLs.
process.env.ZWAVE_WS_URL = 'ws://zwavejs.test:3000';
