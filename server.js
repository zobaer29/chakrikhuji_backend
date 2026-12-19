const cors = require("cors");
const express = require("express");

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get("/", (_req, res) => {
  res.json({ message: "ChakriKhuji API is running" });
});

app.listen(port, () => {
  console.log(`Server listening on port ${port}`);
});
