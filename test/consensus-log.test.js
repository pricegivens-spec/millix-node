import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import config from '../core/config/config';
import console from '../core/console';
import consensusLog from '../core/wallet/consensus-log';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';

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
