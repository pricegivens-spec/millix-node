import fs from 'fs';
import path from 'path';
import util from 'util';
import config from '../config/config';

/*
 * keeps what the consensus says about this wallet's own payments: each line
 * the consensus prints about one of them (wallet-transaction-consensus.js,
 * _say) is also appended here, with its time, to logs/consensus.log under the
 * node's data folder. console.log drops every line unless the node runs with
 * --debug, and Tangled starts it without, so nothing else keeps why a payment
 * is still pending. Only the wallet's own payments are written, so the file
 * stays small. Writes are queued in order and never wait a round: a write
 * that fails is dropped and never reaches the consensus.
 */
export class ConsensusLog {
    constructor(folder = () => path.join(config.DATABASE_CONNECTION.FOLDER, 'logs')) {
        this.folder  = folder;
        this.writing = Promise.resolve();
        this.made    = false;
    }

    write(...parts) {
        try {
            const line   = `${new Date().toISOString()} ${util.format(...parts)}\n`;
            this.writing = this.writing.then(() => this._append(line)).catch(() => undefined);
        }
        catch {
            // a line that cannot be made is not kept
        }
        return this.writing;
    }

    _append(line) {
        const folder = this.folder();
        const made   = this.made ? Promise.resolve() : fs.promises.mkdir(folder, {recursive: true}).then(() => this.made = true);
        return made.then(() => fs.promises.appendFile(path.join(folder, 'consensus.log'), line));
    }
}


export default new ConsensusLog();
