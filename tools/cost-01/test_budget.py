import unittest
from budget import *
class TestBudget(unittest.TestCase):
    def setUp(self):
        self.p=read('plan.json')
        self.p.update(currency='USD',tariffs={'firestore.reads':dict(price=2,per=100,remainingAllowance=12000,source='test only')})
    def result(self):return model(self.p,Path('.'))
    def test_rate(self):self.assertEqual(self.result()['variableSubtotal'],'2.8')
    def test_free(self):
        self.p['workloads']['voteSubmissions']=50
        self.assertEqual(self.result()['variableSubtotal'],'0')
    def test_marginal(self):self.assertEqual(self.result()['resources']['firestore.reads']['nextSubmissionCost'],'0.2428')
    def test_fixed(self):
        self.p.update(fixed=20,allocation=Decimal('0.25'),limit=7)
        self.assertEqual(self.result()['selectedSubtotal'],'7.8')
        self.assertIn('exceed',self.result()['budgetStatus'])
    def test_unknown(self):
        self.p['workloads']['idleHours']=1
        self.assertIsNone(self.result()['resources']['firestore.writes']['usage'])
    def test_no_prices(self):
        self.p=read('plan.json')
        self.assertIsNone(self.result()['selectedSubtotal'])
    def test_cpu(self):self.assertEqual(self.result()['resources']['workers.cpuMs']['usage'],'72083.58')
    def test_unqualified(self):
        self.assertFalse(self.result()['qualified'])
        self.assertIsNone(self.result()['electionTotal'])
        self.assertEqual(self.result()['optimizationInputs'],[])
    def test_negative(self):
        self.p['workloads']['idleHours']=-1
        with self.assertRaises(ValueError):self.result()
    def test_bad_unit(self):
        self.p['tariffs']['firestore.reads']['per']=0
        with self.assertRaises(ValueError):self.result()
    def test_proxy(self):
        self.p['tariffs']['rtdb.requests']=self.p['tariffs']['firestore.reads']
        with self.assertRaises(ValueError):self.result()
    def test_allowance_once(self):
        self.p['workloads']['adminSessions']=1
        self.assertEqual(self.result()['variableSubtotal'],'7.94')
