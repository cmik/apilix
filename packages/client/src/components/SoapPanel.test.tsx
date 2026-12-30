// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const xml = `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:soap12="http://schemas.xmlsoap.org/wsdl/soap12/" xmlns:tns="urn:svc" targetNamespace="urn:svc">
  <message name="In"><part name="id"/></message>
  <portType name="P"><operation name="Get"><input message="tns:In"/></operation><operation name="Only12"><input message="tns:In"/></operation></portType>
  <binding name="B11" type="tns:P"><soap:binding/><operation name="Get"><soap:operation soapAction="a11"/></operation></binding>
  <binding name="B12" type="tns:P"><soap12:binding/><operation name="Get"><soap12:operation soapAction="a12"/></operation><operation name="Only12"><soap12:operation soapAction="o12"/></operation></binding>
  <service name="S"><port name="1" binding="tns:B12"/><port name="2" binding="tns:B11"/></service></definitions>`;
vi.mock('../api', () => ({ fetchWsdl: async () => xml }));
vi.mock('./CodeEditor', () => ({ default: () => null }));

import SoapPanel from './SoapPanel';

describe('SoapPanel', () => {
  it('sets the action that goes with the version', async () => {
    const on = { env: vi.fn(), action: vi.fn(), version: vi.fn() };
    const panel = (action: string) => <SoapPanel envelope="" action={action} version="1.1" wsdlUrl="https://x.test/?wsdl" onEnvelopeChange={on.env} onActionChange={on.action} onVersionChange={on.version} onWsdlUrlChange={() => {}} />;
    const { rerender } = render(panel(''));
    fireEvent.click(screen.getByText('SOAP Settings'));
    fireEvent.click(screen.getByText('Fetch'));
    const select = (await screen.findByText('Only12')).closest('select')!;

    fireEvent.change(select, { target: { value: '0' } });
    expect(on.version).not.toHaveBeenCalled();
    expect(on.action).toHaveBeenLastCalledWith('a11');

    rerender(panel('typed by hand'));
    fireEvent.change(screen.getByDisplayValue('1.1'), { target: { value: '1.2' } });
    expect(on.action).toHaveBeenLastCalledWith('a11');

    rerender(panel('a11'));
    fireEvent.change(screen.getByDisplayValue('1.1'), { target: { value: '1.2' } });
    expect(on.action).toHaveBeenLastCalledWith('a12');

    fireEvent.change(select, { target: { value: '1' } });
    expect(on.version).toHaveBeenLastCalledWith('1.2');
    expect(on.action).toHaveBeenLastCalledWith('o12');
    expect(on.env.mock.lastCall![0]).toContain('soap12:Envelope');
  });
});
