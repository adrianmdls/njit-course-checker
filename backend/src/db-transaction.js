module.exports = async function withTransaction(pool, work, { readCommitted = false } = {}) {
  const connection = await pool.getConnection();
  let reusable = true;
  try {
    if (readCommitted) await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { reusable = false; }
    throw error;
  } finally {
    if (reusable) connection.release();
    else connection.destroy();
  }
};
