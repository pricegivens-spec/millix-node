import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import config from '../core/config/config';
import console from '../core/console';
import consensusLog from '../core/wallet/consensus-log';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import database from '../database/database';
import network from '../net/network';
import peer from '../net/peer';
import walletSync from '../core/wallet/wallet-sync';
import cache from '../core/cache';

const NOW = 1_800_000_000_000;

function setUp(t, folder) {
    const clock     = {now: NOW};
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    t.mock.method(Date, 'now', () => clock.now);
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    consensusLog.folder = () => folder;
    consensusLog.made   = false;
    return {consensus, clock};
}

// a round on its last try, as _nextConsensusRound finds it
function lastRound(consensus, transactionID, isWallet) {
    const round = {
        is_wallet_transaction             : isWallet,
        active                            : true,
        consensus_round_count             : config.CONSENSUS_ROUND_VALIDATION_MAX - 1,
        consensus_round_validation_count  : 0,
        consensus_round_invalid_count     : 0,
        consensus_round_double_spend_count: 0,
        consensus_round_not_found_count   : 0,
        consensus_round_response          : [{}],
        consensus_round_node_discard      : new Set(),
        resolve                           : () => round.resolved = true
    };
    consensus._consensusRoundState[transactionID] = round;
    return round;
}

const folderOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'consensus-log-'));
const linesIn  = folder => {
    const file = path.join(folder, 'consensus.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};

test('a wallet payment set aside writes its lines, the same text printed, and one line when the pick lets it back', async t => {
    const folder               = folderOf();
    const {consensus, clock}   = setUp(t, folder);
    lastRound(consensus, 'payment', true);
    consensus._nextConsensusRound('payment');
    clock.now = NOW + 61 * 1000;
    consensus._getPendingTransactionExclusions();
    consensus._getPendingTransactionExclusions();   // let back once: a second pass writes nothing more
    await consensusLog.writing;

    const lines = linesIn(folder);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z \[wallet-transaction-consensus-status\] could not validate transaction payment  using  \d+ consensus rounds$/);
    assert.match(lines[1], /\[wallet-transaction-consensus-status\] set aside payment try 1 asked again in 60 s$/);
    assert.match(lines[2], /\[wallet-transaction-consensus-status\] set aside payment let back: its wait is over$/);
    const printed = console.log.mock.calls.map(call => call.arguments.join(' '));
    assert.ok(printed.includes('[wallet-transaction-consensus-status] set aside payment try 1 asked again in 60 s'));
});

test('a round for someone else\'s transaction writes nothing', async t => {
    const folder        = folderOf();
    const {consensus, clock} = setUp(t, folder);
    lastRound(consensus, 'other', false);
    consensus._nextConsensusRound('other');
    clock.now = NOW + 61 * 1000;
    consensus._getPendingTransactionExclusions();
    await consensusLog.writing;

    assert.deepEqual(linesIn(folder), []);
    assert.ok(console.log.mock.calls.length > 0);   // still printed as before
});

test('a write that fails leaves the round\'s outcome as it is', async t => {
    const outcomes = [];
    for (const broken of [false, true]) {
        const folder = folderOf();
        // a file where the logs folder should be: every write fails
        const target = broken ? path.join(folder, 'not-a-folder') : folder;
        broken && fs.writeFileSync(target, '');
        const {consensus} = setUp(t, broken ? path.join(target, 'logs') : target);
        const round       = lastRound(consensus, 'payment', true);
        consensus._nextConsensusRound('payment');
        await consensusLog.writing;
        outcomes.push({
            active  : round.active,
            resolved: round.resolved,
            aside   : consensus.getRejectedTransactionList().has('payment'),
            retryAt : consensus.getRetryTransactionList().payment,
            lines   : linesIn(target === folder ? folder : path.join(target, 'logs')).length
        });
    }
    assert.deepEqual(outcomes[1], {...outcomes[0], lines: 0});
    assert.equal(outcomes[0].lines, 2);
    assert.equal(outcomes[0].active, false);
});

// this node asked by a peer about a transaction, its check answering as validate does
async function answer(t, consensus, outcome, times) {
    const ws   = {node: 'wss://peer:30000', nodeID: 'peer-1', connectionID: 'connection-1'};
    t.mock.method(consensus, '_validateTransaction', outcome);
    t.mock.method(network, 'getWebSocketByID', () => ws);
    const sent = t.mock.method(peer, 'transactionValidationResponse', () => {});
    for (let i = 0; i < times; i++) {
        consensus._transactionValidationState[ws.nodeID] = {transaction_id: 'payment'};
        consensus._validateTransactionInConsensusRound({transaction_id: 'payment'}, ws);
        await new Promise(resolve => setImmediate(resolve));
    }
    await consensusLog.writing;
    return sent;
}

test('a non-valid answer to a peer writes its line once, not again while the node runs', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    const rejection   = {cause: 'transaction_invalid', transaction_id_fail: 'payment', message: 'invalid transaction found: payment'};
    const sent        = await answer(t, consensus, () => Promise.reject(rejection), 3);

    const lines = linesIn(folder);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[wallet-transaction-consensus-oracle\] answered payment not valid to wss:\/\/peer:30000 \(peer-1\): transaction_invalid fail payment invalid transaction found: payment$/);
    assert.equal(sent.mock.callCount(), 3);   // the peer is answered every time, as before
    assert.equal(sent.mock.calls[2].arguments[0].cause, 'transaction_invalid');
});

test('a valid answer writes nothing', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    const sent        = await answer(t, consensus, () => Promise.resolve(), 2);

    assert.deepEqual(linesIn(folder), []);
    assert.equal(sent.mock.calls[0].arguments[0].valid, true);
});

test('a ruling writes its line with the path that ruled it and the round counters, for anyone\'s transaction', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    t.mock.method(consensus, '_isConsensusPeerAllowed', () => true);
    t.mock.method(database, 'applyShards', async() => []);
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    const round = lastRound(consensus, 'other', false);
    round.consensus_round_count         = 2;
    round.consensus_round_invalid_count = config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX - 1;
    round.transaction                   = {transaction_id: 'other', transaction_input_list: [], transaction_output_list: []};
    round.requestPeerValidation         = () => {};
    round.consensus_round_response      = [{}, {}, {}];
    for (let index = 0; index < config.CONSENSUS_ROUND_NODE_COUNT; index++) {
        round.consensus_round_response[2][`peer-${index}`] = {timestamp: NOW};
        consensus.processTransactionValidationResponse({transaction_id: 'other', valid: false, cause: 'transaction_invalid', transaction_id_fail: 'other'}, {nodeID: `peer-${index}`});
    }
    await new Promise(resolve => setImmediate(resolve));
    await consensusLog.writing;

    const rulings = linesIn(folder).filter(line => line.includes('[wallet-transaction-consensus-ruling]'));
    assert.equal(rulings.length, 1);
    assert.match(rulings[0], new RegExp(`\\[wallet-transaction-consensus-ruling\\] other ruled invalid: every round of its consensus was invalid; ` +
                                        `valid 0, invalid ${config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX}, double spend 0, not found 0; rounds run 3$`));
    // someone else's round: only the ruling is written, none of the round's own lines
    assert.equal(linesIn(folder).length, 1);
});

test('a ruling on request writes its line with its path', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    const repository  = {getTransactionObject: async() => ({transaction_id: 'asked', transaction_input_list: [], transaction_output_list: []}), invalidateTransaction: async() => {}, clearTransactionObjectCache: () => {}};
    t.mock.method(database, 'getRepository', () => repository);
    t.mock.method(database, 'firstShards', async callback => callback('shard_zero'));
    t.mock.method(database, 'applyShards', async callback => callback('shard_zero'));
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async() => {});
    t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction', async() => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    await consensus.invalidateTransaction('asked');
    await consensusLog.writing;

    const lines = linesIn(folder);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[wallet-transaction-consensus-ruling\] asked ruled invalid on request \(invalidate transaction api\)$/);
});

// a wallet payment's round, each peer's answer fed in as processTransactionValidationResponse gets it
function walletRound(t, consensus, overrides = {}) {
    t.mock.method(consensus, '_isConsensusPeerAllowed', () => true);
    const round = lastRound(consensus, 'payment', true);
    Object.assign(round, {
        consensus_round_count   : 0,
        consensus_round_response: [{}],
        transaction             : {transaction_id: 'payment', transaction_input_list: [], transaction_output_list: []},
        requestPeerValidation   : () => {}
    }, overrides);
    return round;
}

function answers(consensus, round, list) {
    const responses = round.consensus_round_response[round.consensus_round_count];
    list.forEach((answer, index) => responses[`peer-${index}`] = {timestamp: NOW});
    list.forEach((answer, index) => consensus.processTransactionValidationResponse({transaction_id: 'payment', ...answer}, {nodeID: `peer-${index}`}));
}

const valid   = {valid: true};
const invalid = {valid: false, cause: 'transaction_invalid', transaction_id_fail: 'payment', message: 'invalid transaction found: payment'};
const source  = {valid: false, cause: 'transaction_invalid', transaction_id_fail: 'source', message: 'invalid transaction found: source'};
const peers   = n => answer => Array(n).fill(answer);

function settled(t) {
    t.mock.method(database, 'applyShards', async() => []);
    t.mock.method(database, 'firstShards', async() => undefined);
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
}

test('a wallet round that ends not valid writes exactly one line, with its counters and each cause; its step lines write nothing', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    t.mock.method(consensus, '_nextConsensusRound', () => {});
    const round = walletRound(t, consensus);
    answers(consensus, round, [...peers(8)(invalid), source, ...peers(3)(valid)]);
    await consensusLog.writing;

    const lines = linesIn(folder);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[wallet-transaction-consensus-status\] payment round 0 not valid: valid 3, invalid 9, double spend 0, not found 0; 12 answered of 12 asked; invalid transaction found ×8; invalid transaction found \(source\) ×1$/);
    assert.ok(console.log.mock.calls.length > 12);   // the step lines are still printed
});

test('a wallet payment that validates on its first try writes nothing', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    settled(t);
    const round = walletRound(t, consensus, {consensus_round_count: config.CONSENSUS_ROUND_VALIDATION_REQUIRED - 1, consensus_round_validation_count: config.CONSENSUS_ROUND_VALIDATION_REQUIRED - 1});
    round.consensus_round_response = Array.from({length: round.consensus_round_count + 1}, () => ({}));
    answers(consensus, round, peers(config.CONSENSUS_ROUND_NODE_COUNT)(valid));
    await new Promise(resolve => setImmediate(resolve));
    await consensusLog.writing;

    assert.equal(round.active, false);   // validated
    assert.deepEqual(linesIn(folder), []);
});

test('a wallet payment set aside that then validates writes its validated line', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    settled(t);
    const round = walletRound(t, consensus, {consensus_round_count: config.CONSENSUS_ROUND_VALIDATION_REQUIRED - 1, consensus_round_validation_count: config.CONSENSUS_ROUND_VALIDATION_REQUIRED - 1});
    round.consensus_round_response = Array.from({length: round.consensus_round_count + 1}, () => ({}));
    consensus._setAside('payment', 60 * 1000);   // an earlier try, in this run
    answers(consensus, round, peers(config.CONSENSUS_ROUND_NODE_COUNT)(valid));
    await new Promise(resolve => setImmediate(resolve));
    await consensusLog.writing;

    const lines = linesIn(folder);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /set aside payment try 1 asked again in 60 s$/);
    assert.match(lines[1], /\[wallet-transaction-consensus-status\] transaction payment validated during consensus round number \d+$/);
});

test('one failed try of one payment (three rounds, then set aside) is five lines', async t => {
    const folder      = folderOf();
    const {consensus} = setUp(t, folder);
    const round       = walletRound(t, consensus);
    for (let index = 0; index < config.CONSENSUS_ROUND_VALIDATION_MAX; index++) {
        // peers split: neither two-thirds valid nor two-thirds invalid
        answers(consensus, round, [...peers(7)(invalid), ...peers(5)(valid)]);
    }
    await consensusLog.writing;

    const lines = linesIn(folder);
    assert.equal(lines.length, config.CONSENSUS_ROUND_VALIDATION_MAX + 2);
    assert.match(lines.at(-2), /could not validate transaction payment/);
    assert.match(lines.at(-1), /set aside payment try 1 asked again in 60 s$/);
    lines.forEach(line => assert.ok(!line.includes('\n')));
    t.diagnostic(`bytes for one failed try: ${fs.statSync(path.join(folder, 'consensus.log')).size}`);
});

// each path that frees a set-aside payment, run on a consensus holding one wallet payment set aside
const FREEING = {
    'its wait is over'                                                 : async(consensus, t, clock) => {
        clock.now = NOW + 61 * 1000;
        consensus._getPendingTransactionExclusions();
    },
    'removed from the set-aside list (removeFromRejectedTransactions)' : async consensus => consensus.removeFromRejectedTransactions('payment'),
    'the set-aside list was reset (resetTransactionValidationRejected)': async consensus => consensus.resetTransactionValidationRejected(),
    'the consensus was restarted (clearState)'                         : async consensus => consensus.clearState(),
    'the wallet had nothing else pending and its outputs are unstable and unspent (update rejected transaction using output status)': async(consensus, t) => {
        cache.removeCacheItem('wallet-consensus', 'update_transaction_rejected');
        const repository = {
            getWalletUnstableTransactions: async() => [],
            listTransactionOutput        : async() => [{transaction_id: 'payment'}],
            findUnstableTransaction      : async() => []
        };
        t.mock.method(consensus, '_readPendingTransactionShards', async readShard => readShard(repository));
        await consensus._selectPendingTransaction(consensus._validationReservations);
    },
    'its invalidation could not be saved, asked again after 60 s'      : async(consensus, t) => {
        t.mock.timers.enable({apis: ['setTimeout']});
        t.mock.method(database, 'applyShards', async() => ['shard_zero']);   // the invalidation fails on a shard
        await consensus._invalidateLoadedTransaction({transaction_id: 'payment', transaction_input_list: [], transaction_output_list: []}, 'source')
                       .catch(() => undefined);
        t.mock.timers.tick(60 * 1000);
    }
};

for (const [path, free] of Object.entries(FREEING)) {
    test(`a set-aside wallet payment let back by "${path}" writes its line once`, async t => {
        const folder             = folderOf();
        const {consensus, clock} = setUp(t, folder);
        lastRound(consensus, 'payment', true);
        consensus._setAside('payment', 60 * 1000);
        delete consensus._consensusRoundState.payment;   // the round is over
        lastRound(consensus, 'other', false);
        consensus._setAside('other', 60 * 1000);          // someone else's: never written

        await free(consensus, t, clock);
        consensus.removeFromRejectedTransactions('payment');   // freed again: nothing more
        await consensusLog.writing;

        const letBack = linesIn(folder).filter(line => line.includes('let back'));
        assert.equal(letBack.length, 1);
        assert.ok(letBack[0].endsWith(`set aside payment let back: ${path}`), letBack[0]);
    });
}
