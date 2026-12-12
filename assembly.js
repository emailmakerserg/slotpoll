// assembly.js — SlotPoll composition root
const path = require('node:path');
const { ProcessTree } = require('./frame/process-tree');
const { UiMirroring } = require('./frame/ui-mirroring');
const { loggerBridge, retentionBridge } = require('./frame/bridge');
const { routesFrom } = require('./frame/action-spec');
const { WebServer } = require('./transport/web-server');

const { Polls } = require('./polls');
const POLLS = require('./polls/vocabulary');

const ALL_RIGHTS = Object.freeze(['polls.read', 'polls.write']);

const DECLARATION = Object.freeze({
  port: 4400,
  host: '127.0.0.1',
  publicDir: path.join(__dirname, 'public'),
  actor: { name: 'operator', rights: ALL_RIGHTS },
  keep: 30,
  watchdogIntervalMs: 60_000,
});

function assemble(world, declaration = DECLARATION) {
  const { clock, store = null, log = null, resolveActor = null, deliver = null } = world;
  const cfg = { ...DECLARATION, ...declaration };

  const tree = new ProcessTree({ now: clock.iso });
  tree.declareStatuses({ up: 'idle', down: 'completed' });
  tree.declareStatuses(POLLS.STATUSES, POLLS.NAMESPACE);

  const mirroring = new UiMirroring(tree);
  const pollsMirror = new UiMirroring(tree, { namespace: POLLS.NAMESPACE });

  const bridges = [
    ...(log ? [loggerBridge(tree, log)] : []),
    retentionBridge(tree, { nodeType: POLLS.NODE_TYPES.POLL, namespace: POLLS.NAMESPACE, keep: cfg.keep }),
  ];

  const polls = new Polls({
    clock,
    store,
    deliver,
    watchdogIntervalMs: cfg.watchdogIntervalMs,
    attentionConfig: cfg.attentionConfig,
  });
  const allActions = [...polls.actions()];
  const actionsByName = Object.fromEntries(allActions.map(spec => [spec.name, spec]));

  const webServer = new WebServer({
    port: cfg.port,
    host: cfg.host,
    publicDir: cfg.publicDir,
    actor: cfg.actor,
    resolveActor,
    streams: {
      'ui-mirroring': mirroring,
      'mirror-polls': pollsMirror,
    },
    routes: routesFrom(allActions),
  });

  return {
    tree, mirroring, pollsMirror, bridges,
    polls, store,
    actions: actionsByName,
    allActions,
    webServer,
  };
}

function boot(system) {
  system.mirroring.attach();
  system.pollsMirror.attach();
  system.bridges.forEach(bridge => bridge.attach());

  const app = system.tree.root({ nodeType: 'App', kind: 'entity', title: 'SlotPoll' });
  app.syncState({ state: 'up' });

  const pollsScope = system.tree.scope(POLLS.NAMESPACE).root({
    nodeType: POLLS.NODE_TYPES.SCOPE,
    kind: 'entity',
    title: 'Polls',
  });
  pollsScope.syncState({ state: 'accepting' });
  system.polls.open({ parentNode: pollsScope });

  return { ...system, app, scopes: { pollsScope } };
}

async function serve(system) {
  if (system.store?.init) await system.store.init();
  if (system.polls?.restore) await system.polls.restore();
  await system.webServer.start();
  return system;
}

async function shutdown(system) {
  const closing = Promise.all([system.polls.close()]);
  await system.webServer.stop();
  await closing;
  system.scopes.pollsScope.syncState({ state: 'closed' });
  system.app.syncState({ state: 'down' });
  [...system.bridges].reverse().forEach(bridge => bridge.detach());
  system.pollsMirror.detach();
  system.mirroring.detach();
  if (system.store?.close) await system.store.close();
}

module.exports = { DECLARATION, ALL_RIGHTS, assemble, boot, serve, shutdown };
