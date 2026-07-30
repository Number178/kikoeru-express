import { validationResult } from 'express-validator';

export const isValidRequest = (req: import('express').Request, res: import('express').Response, sendMessage = true) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    if (sendMessage) {
      res.status(400).json({ errors: errors.array() });
    }
    return false;
  } else {
    return true;
  }
};