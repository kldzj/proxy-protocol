import { execFileSync } from 'child_process';
import path from 'path';
import { expect } from 'chai';
import { ProxyOptions } from '../src';

interface Warning {
  name: string;
  code: string;
  message: string;
}

// Wraps net with each of the options in a fresh process and returns the warnings it emitted.
function warningsFor(...calls: (Partial<ProxyOptions> | null)[]): Warning[] {
  const stdout = execFileSync(
    process.execPath,
    ['--no-warnings', path.join(__dirname, 'fixtures', 'warning-child.js'), JSON.stringify(calls)],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8' }
  );
  return JSON.parse(stdout.trim().split('\n').pop() as string);
}

describe('the warning about options left out', function () {
  this.timeout(30000);

  it('fires once per process, with its own code, when no options are passed', function () {
    const warnings = warningsFor(null, null, {});
    expect(warnings).to.have.length(1);
    expect(warnings[0].name).to.equal('Warning');
    expect(warnings[0].code).to.equal('KLDZJ_PROXY_PROTOCOL_DEFAULTS');
    expect(warnings[0].message).to.include('The strict and overrideRemote options of @kldzj/proxy-protocol were left out.');
  });

  it('names strict alone when only overrideRemote is passed', function () {
    const [warning, ...rest] = warningsFor({ overrideRemote: true });
    expect(rest).to.have.length(0);
    expect(warning.code).to.equal('KLDZJ_PROXY_PROTOCOL_DEFAULTS');
    expect(warning.message).to.include('The strict option of @kldzj/proxy-protocol was left out.');
    expect(warning.message).to.not.include('Without overrideRemote');
  });

  it('names overrideRemote alone when only strict is passed', function () {
    const [warning, ...rest] = warningsFor({ strict: true, timeout: 1000 });
    expect(rest).to.have.length(0);
    expect(warning.message).to.include('The overrideRemote option of @kldzj/proxy-protocol was left out.');
    expect(warning.message).to.not.include('Without strict');
  });

  it('counts an option set to undefined as left out', function () {
    expect(warningsFor({ strict: undefined, overrideRemote: true })).to.have.length(1);
  });

  it('does not fire when both are passed, whatever their values', function () {
    expect(
      warningsFor(
        { strict: true, overrideRemote: true },
        { strict: false, overrideRemote: false },
        { strict: true, overrideRemote: false, ignoreStrictExceptions: true }
      )
    ).to.have.length(0);
  });

  it('fires for the first call that leaves an option out', function () {
    const warnings = warningsFor({ strict: true, overrideRemote: true }, { strict: true }, null);
    expect(warnings).to.have.length(1);
    expect(warnings[0].message).to.include('The overrideRemote option of');
  });
});
