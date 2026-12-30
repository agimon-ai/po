import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('CREATE TABLE crash_marker(i INTEGER); BEGIN IMMEDIATE; INSERT INTO crash_marker VALUES (1)');
process.on('disconnect', () => db.close());
process.send?.('locked');
