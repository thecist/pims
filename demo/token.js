const subject = process.argv[2];
if (!['owner', 'reader', 'projects-api'].includes(subject))
  throw new Error('Choose owner, reader or projects-api.');
const response = await fetch('http://127.0.0.1:4100/token/' + subject, {
  method: 'POST',
  redirect: 'error'
});
if (!response.ok) throw new Error('Start the local demo issuer first.');
console.log((await response.json()).token);
