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
