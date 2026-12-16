import unittest
from spark import *
class Spark(unittest.TestCase):
    def setUp(self):
        self.p=read('plan.json')
        self.c=read('account.json')
    def result(self):return assess(self.p,self.c)
    def test_reads(self):self.assertEqual(self.result()['quotas']['firestore.reads']['screenPercent'],'24.28')
    def test_writes(self):
        x=self.result()['quotas']['firestore.writes']
        self.assertEqual((x['internalOrAdaptive'],x['providerProjection']),('5000','8000'))
    def test_prior_unknown(self):self.assertIsNone(self.result()['quotas']['firestore.writes']['modeledHeadroom'])
    def test_boundary(self):
        self.c['priorUsage']['firestore.writes']=12000
        self.assertEqual(self.result()['quotas']['firestore.writes']['modeledHeadroom'],0)
    def test_exceeds(self):
        self.p['workloads']['voteSubmissions']=2501
        self.assertEqual(self.result()['quotas']['firestore.writes']['state'],'projected exceedance')
    def test_missing(self):
        self.p['workloads']['adminSessions']=1
        self.assertIsNone(self.result()['quotas']['rtdb.downloadBytes']['providerProjection'])
    def test_r2_free(self):self.assertEqual(r2(dict(gbMonths=10,classA=1000000,classB=10000000)),0)
    def test_r2_round(self):self.assertEqual(r2(dict(gbMonths=11,classA=1000001,classB=10000001)),F('4.875'))
    def test_fx(self):
        self.c.update(phpPerUSD=55,fxSource='test only',otherMonthlyUSD=1,r2StandardMonth=dict(gbMonths=0,classA=0,classB=0))
        self.assertEqual(self.result()['selectedMonthlyCharges']['PHP'],'55')
    def test_unknown_total(self):self.assertIsNone(self.result()['selectedMonthlyCharges']['USD'])
    def test_fx_missing(self):self.assertIsNone(money(F(1),None)['PHP'])
    def test_bad_fx(self):
        self.c.update(phpPerUSD=1)
        with self.assertRaises(ValueError):self.result()
