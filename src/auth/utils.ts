import jwt from 'jsonwebtoken';
import md5 from 'md5';

import { config } from '../config';

const issuer = 'http://kikoeru'
const audience = 'http://kikoeru/api'


const signPayload = (payload: any) => jwt.sign(payload, config.jwtsecret, {expiresIn: config.expiresIn});

const signToken = (user: any) => {
  // RFC 7519
  const payload = {
    iss: issuer,
    sub: user.name,
    aud: audience,
    name: user.name,
    group: user.group
  }
  return signPayload(payload)
}

const cmd5 = (str: string) => md5(str + config.md5secret);

export {
  signToken,
  cmd5 as md5,
  issuer,
  audience
}

export {};
