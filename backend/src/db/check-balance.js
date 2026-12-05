const pool = require('./index');

async function checkBalance() {
  try {
    const cardUid = '967AFCBE'; // Example card UID
    const cardResult = await pool.query(
      `SELECT c.id AS card_id, a.id AS account_id, a.balance
       FROM cards c
       JOIN accounts a ON a.id = c.account_id
       WHERE c.uid = $1 AND c.status = 'active'`,
      [cardUid],
    );

    if (cardResult.rows.length === 0) {
      return res.status(404).json({ error: 'Card not found or inactive' });
    }

    const { card_id, account_id, balance } = cardResult.rows[0];
    console.log(`Current balance for card ${card_id}: ETB ${balance}`);
  } catch (err) {
    console.error('Failed to check balance:', err);
  } finally {
    await pool.end();
  }
}

checkBalance();