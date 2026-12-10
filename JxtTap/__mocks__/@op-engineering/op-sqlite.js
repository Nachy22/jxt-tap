const db = {
  execute: jest.fn().mockResolvedValue({ rows: [] }),
  close: jest.fn(),
};

module.exports = {
  open: jest.fn(() => db),
  db,
};
